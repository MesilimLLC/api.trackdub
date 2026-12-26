import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import app from "@/index";
import { createAuth } from "@/auth";
import { provisionUser } from "@/auth/provision";
import { createDb } from "@/db/client";
import { appConfig, dubJobs, idempotency, usageRecords } from "@/db/schema";
import type { Bindings } from "@/types/env";
import { DUB_SETTINGS, FakeAws } from "./fake-aws";

const bindings = {
  ...(env as unknown as Bindings),
  ...DUB_SETTINGS,
};

let aws: FakeAws;
beforeEach(() => {
  aws = FakeAws.install();
});

const USERS = {
  quota: { email: "port-quota@example.com", name: "Quota User", password: "correct-horse-battery-staple" },
  idem: { email: "port-idem@example.com", name: "Idem User", password: "correct-horse-battery-staple" },
  usage: { email: "port-usage@example.com", name: "Usage User", password: "correct-horse-battery-staple" },
  race: { email: "port-race@example.com", name: "Race User", password: "correct-horse-battery-staple" },
};

const PORTAL = "https://portal.trackdub.com";
const jsonHeaders = { "Content-Type": "application/json", Origin: PORTAL };

beforeAll(async () => {
  const auth = createAuth(bindings);
  for (const u of Object.values(USERS)) {
    await provisionUser(auth, { email: u.email, name: u.name, tempPassword: u.password });
  }
});

function sessionCookieFrom(res: Response): string | null {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return null;
  const match = /(better-auth\.session_token=[^;]+)/.exec(setCookie);
  return match ? match[1]! : null;
}

async function signIn(email: string, password: string): Promise<string> {
  const res = await app.request(
    "/api/auth/sign-in/email",
    { method: "POST", headers: jsonHeaders, body: JSON.stringify({ email, password }) },
    bindings,
  );
  expect(res.status).toBe(200);
  return sessionCookieFrom(res)!;
}

async function userIdOf(cookie: string): Promise<string> {
  const res = await app.request("/api/auth/session", { headers: { Cookie: cookie } }, bindings);
  const body = (await res.json()) as { user?: { id?: string } } | null;
  return body!.user!.id!;
}

function tinyWavFile(name = "clip.wav"): File {
  const bytes = new Uint8Array(44);
  const view = new DataView(bytes.buffer);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8);
  return new File([bytes], name, { type: "audio/wav" });
}

async function uploadMedia(cookie: string): Promise<string> {
  const form = new FormData();
  form.append("file", tinyWavFile());
  const res = await app.request(
    "/api/dubs/upload",
    { method: "POST", headers: { Cookie: cookie, Origin: PORTAL }, body: form },
    bindings,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { filePath: string }).filePath;
}

async function createJob(
  cookie: string,
  inputMediaPath: string,
  over: Record<string, unknown> = {},
) {
  return app.request(
    "/api/dubs/",
    {
      method: "POST",
      headers: { ...jsonHeaders, Cookie: cookie },
      body: JSON.stringify({
        projectName: "Port Job",
        sourceLanguage: "en",
        targetLanguage: "es",
        inputMediaPath,
        ...over,
      }),
    },
    bindings,
  );
}

async function setConfig(over: Partial<typeof appConfig.$inferInsert> = {}) {
  const db = createDb(bindings.DB);
  await db.delete(appConfig).where(eq(appConfig.id, "global"));
  await db.insert(appConfig).values({
    id: "global",
    signupMode: "invite_only",
    billingEnabled: false,
    maxActive: 10,
    maxPerDay: 100,
    queuedMaxMs: 30 * 60 * 1000,
    runningMaxMs: 2 * 60 * 60 * 1000,
    changedBy: "test",
    changedAt: new Date(),
    ...over,
  });
}

describe("dubs backend port", () => {
  it("enforces configured admission quotas", async () => {
    await setConfig({ maxActive: 1, maxPerDay: 100 });
    const cookie = await signIn(USERS.quota.email, USERS.quota.password);
    const filePath = await uploadMedia(cookie);

    const first = await createJob(cookie, filePath, { projectName: "One" });
    expect(first.status).toBe(201);

    const { id } = (await first.json()) as { id: string };
    const repeat = await createJob(cookie, filePath, { projectName: "One" });
    expect(repeat.status).toBe(200);
    expect(((await repeat.json()) as { id: string }).id).toBe(id);

    const second = await createJob(cookie, filePath, { projectName: "Two", targetLanguage: "fr" });
    expect(second.status).toBe(403);
    const body = (await second.json()) as {
      error: { code: string; details?: { reason?: string } };
    };
    expect(body.error.code).toBe("ADMISSION_DENIED");
    expect(body.error.details?.reason).toBe("active_limit");
  });

  it("returns the original job for a reused idempotency key and releases stale claims", async () => {
    await setConfig();
    const cookie = await signIn(USERS.idem.email, USERS.idem.password);
    const userId = await userIdOf(cookie);
    const filePath = await uploadMedia(cookie);
    const db = createDb(bindings.DB);

    // Stale claim pointing at a nonexistent job must be released, not deadlock.
    const staleKey = "stale-key";
    const staleHash = await hashKey(userId, staleKey);
    await db.insert(idempotency).values({
      id: staleHash,
      userId,
      jobId: "missing-job",
      createdAt: new Date(Date.now() - 5 * 60 * 1000),
      updatedAt: new Date(),
    });
    const recovered = await createJob(cookie, filePath, { idempotencyKey: staleKey });
    expect(recovered.status).toBe(201);

    const key = "same-key";
    const otherPath = await uploadMedia(cookie);
    const a = await createJob(cookie, otherPath, { idempotencyKey: key, projectName: "First" });
    expect(a.status).toBe(201);
    const jobA = (await a.json()) as { id: string };

    const b = await createJob(cookie, otherPath, {
      idempotencyKey: key,
      projectName: "Changed Params",
      targetLanguage: "fr",
    });
    expect(b.status).toBe(200);
    const jobB = (await b.json()) as { id: string; projectName: string };
    expect(jobB.id).toBe(jobA.id);
    expect(jobB.projectName).toBe("First");

    const rows = await db.select().from(dubJobs).where(eq(dubJobs.userId, userId));
    expect(rows).toHaveLength(2);

    // A new key that hits the active-job dedupe is pointed at that job.
    const c = await createJob(cookie, otherPath, { idempotencyKey: "second-key" });
    expect(c.status).toBe(200);
    expect(((await c.json()) as { id: string }).id).toBe(jobA.id);
    const [claim] = await db
      .select()
      .from(idempotency)
      .where(eq(idempotency.id, await hashKey(userId, "second-key")));
    expect(claim?.jobId).toBe(jobA.id);
  });

  it("does not take over a key whose job is still being created", async () => {
    await setConfig();
    const cookie = await signIn(USERS.race.email, USERS.race.password);
    const userId = await userIdOf(cookie);
    const filePath = await uploadMedia(cookie);
    const db = createDb(bindings.DB);
    await db.insert(idempotency).values({
      id: await hashKey(userId, "in-flight"),
      userId,
      jobId: "not-inserted-yet",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await createJob(cookie, filePath, { idempotencyKey: "in-flight" });

    expect(res.status).toBe(409);
    expect(await db.select().from(dubJobs).where(eq(dubJobs.userId, userId))).toHaveLength(0);
  });

  it.each([
    ["active", { maxActive: 1, maxPerDay: 100 }, "active_limit"],
    ["daily", { maxActive: 100, maxPerDay: 1 }, "daily_limit"],
  ])("holds the %s limit against concurrent submissions", async (_name, limits, reason) => {
    await setConfig(limits);
    const cookie = await signIn(USERS.race.email, USERS.race.password);
    const userId = await userIdOf(cookie);
    const filePath = await uploadMedia(cookie);
    const db = createDb(bindings.DB);
    await db.delete(dubJobs).where(eq(dubJobs.userId, userId));

    const results = await Promise.all(
      ["es", "fr", "de", "it"].map((targetLanguage) => createJob(cookie, filePath, { targetLanguage })),
    );

    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
    const refused = results.find((r) => r.status === 403)!;
    expect(((await refused.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe(reason);
    expect(await db.select().from(dubJobs).where(eq(dubJobs.userId, userId))).toHaveLength(1);
  });

  /** A user with no jobs, an upload and no quota in the way. */
  async function freshJobs() {
    await setConfig();
    const cookie = await signIn(USERS.race.email, USERS.race.password);
    const userId = await userIdOf(cookie);
    const filePath = await uploadMedia(cookie);
    const db = createDb(bindings.DB);
    await db.delete(dubJobs).where(eq(dubJobs.userId, userId));
    await db.delete(idempotency).where(eq(idempotency.userId, userId));
    const create = async (over: Record<string, unknown> = {}) => {
      const res = await createJob(cookie, filePath, over);
      return { status: res.status, id: ((await res.json()) as { id?: string }).id };
    };
    return { cookie, userId, db, create };
  }

  it("answers with the job the key was claimed for while this request was running", async () => {
    const { userId, db, create } = await freshJobs();
    await create({ targetLanguage: "es" });
    const other = await create({ targetLanguage: "fr" });
    aws.before("s3:GET", async () => {
      await db.insert(idempotency).values({
        id: await hashKey(userId, "taken"),
        userId,
        jobId: other.id!,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    const res = await create({ targetLanguage: "es", idempotencyKey: "taken" });

    expect(res).toEqual({ status: 200, id: other.id });
  });

  it("does not insert a job for a claim that was taken away", async () => {
    const { userId, db, create } = await freshJobs();
    await bindings.DB.prepare(
      "CREATE TRIGGER displace AFTER INSERT ON idempotency BEGIN DELETE FROM idempotency WHERE id = NEW.id; END",
    ).run();
    try {
      expect((await create({ idempotencyKey: "displaced" })).status).toBe(409);
      expect(await db.select().from(dubJobs).where(eq(dubJobs.userId, userId))).toHaveLength(0);
    } finally {
      await bindings.DB.prepare("DROP TRIGGER displace").run();
    }
  });

  it("does not cancel a job whose usage can't be recorded", async () => {
    const { cookie, db, create } = await freshJobs();
    const { id } = await create();
    const cancel = () =>
      app.request(`/api/dubs/${id}`, { method: "DELETE", headers: { Cookie: cookie, Origin: PORTAL } }, bindings);
    await bindings.DB.prepare(
      "CREATE TRIGGER no_usage BEFORE INSERT ON usage_records BEGIN SELECT RAISE(ABORT, 'down'); END",
    ).run();
    try {
      expect((await cancel()).status).toBe(500);
      const [job] = await db.select().from(dubJobs).where(eq(dubJobs.id, id!));
      expect(job?.status).toBe("Queued");
    } finally {
      await bindings.DB.prepare("DROP TRIGGER no_usage").run();
    }
    expect((await cancel()).status).toBe(200);
  });

  it("records a usage row when canceling makes a job terminal", async () => {
    const db = createDb(bindings.DB);
    await db.delete(appConfig).where(eq(appConfig.id, "global"));
    const cookie = await signIn(USERS.usage.email, USERS.usage.password);
    const userId = await userIdOf(cookie);
    const filePath = await uploadMedia(cookie);

    const created = await createJob(cookie, filePath);
    expect(created.status).toBe(201);
    const job = (await created.json()) as { id: string };

    const cancel = await app.request(
      `/api/dubs/${job.id}`,
      { method: "DELETE", headers: { Cookie: cookie, Origin: PORTAL } },
      bindings,
    );
    expect(cancel.status).toBe(200);

    const [usage] = await db
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.id, job.id))
      .limit(1);
    expect(usage?.userId).toBe(userId);
    expect(usage?.finalStatus).toBe("Cancelled");
  });
});

async function hashKey(userId: string, key: string): Promise<string> {
  const data = new TextEncoder().encode(`${userId}\u0000${key}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
