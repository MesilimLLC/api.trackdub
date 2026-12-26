import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { admit } from "@/domain/admission";
import { isJobScopedArtifactKey } from "@/domain/artifact";
import {
  checkoutPriceAllowed,
  foldEvents,
  reduceEntitlement,
  verifyStripeSignature,
  type StripeEventLite,
} from "@/domain/billing";
import { resolvePreset, sourcesOf, targetsFor, validateCatalog } from "@/domain/catalog";
import { invitationState, normalizeEmail } from "@/domain/invitation";
import { applyEvent, evaluateDeadline, isTerminal } from "@/domain/jobState";
import { redactForLog, userSafeMessage } from "@/domain/sanitize";
import { decideSignup } from "@/domain/signup";

const NOW = new Date("2025-01-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("jobState", () => {
  it("allows exactly these transitions", () => {
    const statuses = ["uploading", "queued", "running", "cancel_requested", "canceled", "succeeded", "failed"] as const;
    const events = [
      "enqueued",
      "enqueue_failed",
      "worker_started",
      "worker_succeeded",
      "worker_failed",
      "user_cancel",
      "worker_stopped",
      "deadline_exceeded",
    ] as const;
    const allowed: string[] = [];
    for (const status of statuses) {
      for (const failedByTimeout of [false, true]) {
        for (const event of events) {
          const r = applyEvent({ status, failedByTimeout }, event);
          if (!r.ok) continue;
          const from = failedByTimeout ? `${status}(timeout)` : status;
          const to = r.next.failedByTimeout ? `${r.next.status}(timeout)` : r.next.status;
          allowed.push(`${from} ${event} ${to}`);
        }
      }
    }
    const active = [
      "uploading enqueued queued",
      "uploading enqueue_failed failed",
      "queued worker_started running",
      "queued worker_failed failed",
      "queued user_cancel canceled",
      "queued deadline_exceeded failed(timeout)",
      "running worker_succeeded succeeded",
      "running worker_failed failed",
      "running user_cancel cancel_requested",
      "running deadline_exceeded failed(timeout)",
      "cancel_requested worker_succeeded succeeded",
      "cancel_requested worker_failed failed",
      "cancel_requested worker_stopped canceled",
      "cancel_requested deadline_exceeded failed(timeout)",
    ];
    const expected = [
      ...active,
      ...active.map((line) => line.replace(/^(\S+)/, "$1(timeout)")),
      "failed(timeout) worker_succeeded succeeded",
      "failed(timeout) worker_failed failed",
      "failed(timeout) worker_stopped canceled",
    ];
    expect(allowed.sort()).toEqual(expected.sort());
  });

  it("runs the normal lifecycle and treats terminals as terminal", () => {
    expect(applyEvent({ status: "queued", failedByTimeout: false }, "worker_started")).toEqual({
      ok: true,
      next: { status: "running", failedByTimeout: false },
    });
    expect(applyEvent({ status: "running", failedByTimeout: false }, "worker_succeeded")).toEqual({
      ok: true,
      next: { status: "succeeded", failedByTimeout: false },
    });
    expect(isTerminal("succeeded")).toBe(true);
    expect(isTerminal("cancel_requested")).toBe(false);
    expect(applyEvent({ status: "succeeded", failedByTimeout: false }, "worker_failed")).toEqual({
      ok: false,
      error: "invalid_transition",
    });
  });

  it("allows a late worker outcome to replace a timeout failure", () => {
    const r = applyEvent({ status: "failed", failedByTimeout: true }, "worker_succeeded");
    expect(r).toEqual({ ok: true, next: { status: "succeeded", failedByTimeout: false } });
  });

  it("applies the running deadline to cancel_requested jobs", () => {
    const queuedAt = new Date(0);
    const startedAt = new Date(1000);
    const cfg = { queuedMaxMs: 500, runningMaxMs: 1000 };
    expect(
      evaluateDeadline({ status: "cancel_requested", queuedAt, startedAt }, new Date(2000), cfg),
    ).toBe("ok");
    expect(
      evaluateDeadline({ status: "cancel_requested", queuedAt, startedAt }, new Date(2001), cfg),
    ).toBe("timeout");
  });
});

describe("admission", () => {
  const base = {
    emailVerified: true,
    active: 0,
    createdToday: 0,
    limits: { maxActive: 5, maxPerDay: 20 },
    billing: { enabled: false },
  };
  it("rejects unverified, over-limit, and unentitled callers", () => {
    expect(admit({ ...base, emailVerified: false })).toEqual({
      allow: false,
      reason: "email_unverified",
    });
    expect(admit({ ...base, active: 5 })).toEqual({ allow: false, reason: "active_limit" });
    expect(admit({ ...base, createdToday: 20 })).toEqual({ allow: false, reason: "daily_limit" });
    expect(admit({ ...base, billing: { enabled: true } })).toEqual({
      allow: false,
      reason: "entitlement_required",
    });
    expect(
      admit({
        ...base,
        billing: { enabled: true, entitlement: { allowsJobs: true, plan: "pro" } },
      }),
    ).toEqual({ allow: true });
  });
});

describe("invitations and signup", () => {
  it("classifies invitation state", () => {
    expect(invitationState({ createdAt: NOW }, NOW)).toBe("pending");
    expect(invitationState({ createdAt: new Date(NOW.getTime() - 8 * DAY) }, NOW)).toBe(
      "expired",
    );
    expect(invitationState({ createdAt: NOW, usedAt: NOW }, NOW)).toBe("used");
    expect(invitationState({ createdAt: NOW, revokedAt: NOW }, NOW)).toBe("revoked");
  });

  it("requires a pending invitation in invite_only mode and normalizes email", () => {
    const invitation = { id: "i1", emailNormalized: "a@b.co", createdAt: NOW };
    expect(normalizeEmail(" A@B.CO ")).toBe("a@b.co");
    expect(
      decideSignup({
        mode: "invite_only",
        email: "A@B.CO",
        emailVerified: true,
        provider: "password",
        invitation,
        now: NOW,
      }),
    ).toEqual({ allow: true, consumeInvitationId: "i1" });
    expect(
      decideSignup({
        mode: "invite_only",
        email: "a@b.co",
        emailVerified: true,
        provider: "password",
        invitation: undefined,
        now: NOW,
      }),
    ).toEqual({ allow: false, reason: "invitation_required" });
  });
});

describe("billing", () => {
  it("folds events order-insensitively and only grants for active/trialing", () => {
    const active: StripeEventLite = {
      id: "evt_1",
      created: 10,
      type: "customer.subscription.updated",
      subscriptionId: "sub_1",
      status: "active",
      plan: "price_pro",
      periodEnd: 1000,
    };
    const canceled: StripeEventLite = {
      ...active,
      id: "evt_2",
      created: 20,
      type: "customer.subscription.deleted",
      status: "canceled",
    };
    expect(foldEvents([active, canceled])?.allowsJobs).toBe(false);
    expect(foldEvents([canceled, active])?.allowsJobs).toBe(false);
    expect(reduceEntitlement(undefined, active)?.allowsJobs).toBe(true);
    expect(reduceEntitlement(undefined, { ...active, status: "past_due" })?.allowsJobs).toBe(false);
    expect(checkoutPriceAllowed("price_pro", ["price_pro"])).toBe(true);
    expect(checkoutPriceAllowed("", ["price_pro"])).toBe(false);
  });

  it("verifies Stripe signatures", () => {
    const secret = "whsec_test";
    const payload = '{"id":"evt_1"}';
    const t = 1_700_000_000;
    const sig = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
    expect(verifyStripeSignature(payload, `t=${t},v1=${sig}`, secret, t, 300)).toBe(true);
    expect(verifyStripeSignature(payload, `t=${t},v1=${sig}`, secret, t + 301, 300)).toBe(false);
    expect(verifyStripeSignature(payload, `t=${t},v1=deadbeef`, secret, t, 300)).toBe(false);
  });
});

describe("sanitize, catalog, artifact", () => {
  it("redacts paths, ARNs, bucket names and stack frames", () => {
    const raw =
      "failed at /srv/app/x.py:10 in s3://secret-bucket/key open '/tmp' src/config/app.json";
    const out = userSafeMessage(raw);
    expect(out).not.toMatch(/\/srv|\/tmp|src\/config|s3:\/\//);
    expect(userSafeMessage("arn:aws:s3:::my-bucket/key")).not.toContain("my-bucket");
  });

  it("keeps ordinary lines that start with \"at\" and removes stack frames", () => {
    const message = "at least one input file is required";
    expect(userSafeMessage(message)).toBe(message);
    const stack = [
      "Failed",
      "    at processFile (/srv/app/main.js:10:2)",
      "    at /srv/app/main.js:3:1",
      "    at new Promise (<anonymous>)",
    ].join("\n");
    expect(userSafeMessage(stack)).toBe("Failed");
  });

  it("redacts dualstack S3 hosts", () => {
    const out = userSafeMessage("https://private-bucket.s3.dualstack.us-east-1.amazonaws.com/key");
    expect(out).not.toContain("private-bucket");
  });

  it("redacts signatures, bearer tokens and JWTs for logs", () => {
    const out = redactForLog("Authorization: Bearer abc123 https://x/f?X-Amz-Signature=deadbeef");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("deadbeef");
  });

  it("resolves catalog presets and validates duplicates/conflicts", () => {
    const rows = [
      { source: "en", target: "es", preset: "p1", readiness: "qualified" as const },
      { source: "en", target: "zh", preset: "p2", readiness: "experimental" as const },
    ];
    expect(sourcesOf(rows)).toEqual(["en"]);
    expect(targetsFor(rows, "en")).toEqual(["es", "zh"]);
    expect(resolvePreset(rows, "en", "zh")?.preset).toBe("p2");
    expect(validateCatalog(rows)).toEqual([]);
    expect(
      validateCatalog([
        { source: "en", target: "es", preset: "p1", readiness: "qualified" },
        { source: "en", target: "es", preset: "p2", readiness: "qualified" },
      ]),
    ).toEqual([{ kind: "conflicting_preset", source: "en", target: "es", presets: ["p1", "p2"] }]);
  });

  it("only accepts job-scoped artifact keys", () => {
    expect(isJobScopedArtifactKey("j1", "runs/j1/out.mp4")).toBe(true);
    expect(isJobScopedArtifactKey("j1", "runs/j1/dub..mp4")).toBe(true);
    expect(isJobScopedArtifactKey("j1", "runs/j1/a//b.mp4")).toBe(true);
    expect(isJobScopedArtifactKey("j1", "runs/j1/dir/")).toBe(true);
    expect(isJobScopedArtifactKey("j1", "runs/j2/out.mp4")).toBe(false);
    expect(isJobScopedArtifactKey("j1", "runs/j1/../j2/out.mp4")).toBe(false);
    expect(isJobScopedArtifactKey("j1", "/runs/j1/out.mp4")).toBe(false);
  });
});
