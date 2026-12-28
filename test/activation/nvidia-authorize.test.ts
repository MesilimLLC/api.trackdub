import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { __resetAzureKeyCache } from "@/activation/lib/azure-sas";
import { __resetAzureTokenCache } from "@/activation/lib/azure-token";
import { NVIDIA_CATALOG, type NvidiaCatalog } from "@/activation/lib/nvidia-catalog";
import { createNvidiaRoute } from "@/activation/routes/nvidia";
import type { ActivationBindings, ActivationEnv } from "@/activation/types";
import { FAKE_CLIENT_SECRET, createFakeAzure, type FakeAzure } from "./azure-fake";
import { bindings, fingerprint, seedLicense } from "./helpers";

const testCatalog: NvidiaCatalog = {
  "test-voice-enabled": {
    blobBase: "afx/3.0.0/turing.zip",
    partCount: 3,
    feature: "nvidia_studio_voice",
    status: "enabled",
    disabledReason: "blocked",
    recordIds: [],
  },
  "test-lipsync-enabled": {
    blobBase: "maxine-lipsync/1.2.1.0/libs-linux-x64.tar.gz",
    partCount: 1,
    feature: "nvidia_lipsync",
    status: "enabled",
    disabledReason: "blocked",
    recordIds: [],
  },
  "test-disabled": {
    blobBase: "afx/3.0.0/ampere.zip",
    partCount: 10,
    feature: "nvidia_studio_voice",
    status: "disabled",
    disabledReason: "redistribution_unconfirmed",
    recordIds: [],
  },
  "test-blocked": {
    blobBase: "maxine-lipsync/1.2.1.0/models.zip",
    partCount: 2,
    feature: "nvidia_lipsync",
    status: "disabled",
    disabledReason: "blocked",
    recordIds: [],
  },
  "test-allowlist": {
    blobBase: "afx/speaker-focus-ea/ea.zip",
    partCount: 2,
    feature: "nvidia_studio_voice",
    status: "restricted-allowlist",
    disabledReason: "blocked",
    recordIds: [],
  },
  "test-allowlist-unpublished": {
    blobBase: "afx/speaker-focus-ea/none.zip",
    partCount: 0,
    feature: "nvidia_studio_voice",
    status: "restricted-allowlist",
    disabledReason: "blocked",
    recordIds: [],
  },
};

const app = new Hono<ActivationEnv>();
app.route("/nvidia", createNvidiaRoute(testCatalog));

function env(overrides: Partial<ActivationBindings> = {}): ActivationBindings {
  return {
    ...bindings,
    AZURE_TENANT_ID: "95f4ac08-65b5-49f3-97b3-b742184acaac",
    AZURE_NVIDIA_SAS_SIGNER_CLIENT_ID: "f12c8096-5577-4010-84f2-cfcd1f474bcb",
    AZURE_STORAGE_ACCOUNT: "sttd242dkfedvehtze",
    AZURE_NVIDIA_CONTAINER: "nvidia-restricted",
    AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET: { get: async () => FAKE_CLIENT_SECRET },
    ...overrides,
  };
}

async function authorize(body: unknown, overrides: Partial<ActivationBindings> = {}): Promise<Response> {
  return app.request(
    "/nvidia/authorize",
    { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) },
    env(overrides),
  );
}

async function grant(licenseId: string, ...features: string[]): Promise<void> {
  for (const feature of features) {
    await bindings.DB.prepare("INSERT INTO license_features (license_id, feature) VALUES (?, ?)")
      .bind(licenseId, feature)
      .run();
  }
}

async function activate(licenseId: string, fp: string, status = "active"): Promise<void> {
  await bindings.DB.prepare(
    `INSERT INTO activations (id, license_id, fingerprint_hash, status) VALUES (?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), licenseId, fp, status)
    .run();
}

async function activationSnapshot(): Promise<string> {
  const rows = await bindings.DB.prepare("SELECT * FROM activations ORDER BY id").all();
  return JSON.stringify(rows.results);
}

interface Setup {
  licenseId: string;
  key: string;
  fp: string;
}

async function entitled(features: string[], tier = "pro"): Promise<Setup> {
  const { licenseId, licenseKey } = await seedLicense({ tier });
  const fp = await fingerprint(`device-${licenseId}`);
  await activate(licenseId, fp);
  await grant(licenseId, ...features);
  return { licenseId, key: licenseKey, fp };
}

let fake: FakeAzure;

beforeEach(() => {
  __resetAzureKeyCache();
  __resetAzureTokenCache();
  fake = createFakeAzure();
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /nvidia/authorize: allow", () => {
  it("returns one signed read-only URL per blob for an entitled, activated device", async () => {
    const s = await entitled(["nvidia_studio_voice"]);
    const before = Date.now();
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      artifact_id: string;
      expires_at: string;
      parts: Array<{ index: number; blob: string; url: string }>;
    };
    expect(body.artifact_id).toBe("test-voice-enabled");
    expect(Date.parse(body.expires_at)).toBeLessThanOrEqual(before + 30 * 60 * 1000 + 2000);
    expect(body.parts.map((p) => p.index)).toEqual([1, 2, 3]);
    expect(body.parts.map((p) => p.blob)).toEqual([
      "afx/3.0.0/turing.zip.part001",
      "afx/3.0.0/turing.zip.part002",
      "afx/3.0.0/turing.zip.part003",
    ]);
    for (const part of body.parts) {
      const url = new URL(part.url);
      expect(url.origin).toBe("https://sttd242dkfedvehtze.blob.core.windows.net");
      expect(url.pathname).toBe(`/nvidia-restricted/${part.blob}`);
      expect(url.searchParams.get("sp")).toBe("r");
      expect(url.searchParams.get("sr")).toBe("b");
      expect(url.searchParams.get("spr")).toBe("https");
      expect(url.searchParams.get("sv")).toBe("2022-11-02");
      expect(url.searchParams.get("se")).toBe(body.expires_at);
      expect(url.searchParams.get("sig")).toBeTruthy();
    }
    // Distinct blobs have distinct signatures.
    expect(new Set(body.parts.map((p) => new URL(p.url).searchParams.get("sig"))).size).toBe(3);
  });

  it("serves a lipsync artifact to a lipsync-flagged license only", async () => {
    const lipsync = await entitled(["nvidia_lipsync"]);
    const ok = await authorize({ key: lipsync.key, fingerprint: lipsync.fp, artifact_id: "test-lipsync-enabled" });
    expect(ok.status).toBe(200);
    const voiceOnly = await entitled(["nvidia_studio_voice"]);
    const denied = await authorize({
      key: voiceOnly.key,
      fingerprint: voiceOnly.fp,
      artifact_id: "test-lipsync-enabled",
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "feature_not_enabled", feature: "nvidia_lipsync" });
  });
});

describe("POST /nvidia/authorize: denials", () => {
  it("rejects malformed bodies", async () => {
    const s = await entitled(["nvidia_studio_voice"]);
    const cases: Array<[unknown, string]> = [
      ["not json", "invalid_key"],
      ["null", "invalid_artifact"],
      [{ fingerprint: s.fp, artifact_id: "test-voice-enabled" }, "invalid_key"],
      [{ key: s.key, fingerprint: "ABC", artifact_id: "test-voice-enabled" }, "invalid_fingerprint"],
      [{ key: s.key, fingerprint: s.fp }, "invalid_artifact"],
      [{ key: s.key, fingerprint: s.fp, artifact_id: "../../etc/passwd" }, "invalid_artifact"],
      [{ key: s.key, fingerprint: s.fp, artifact_id: 5 }, "invalid_artifact"],
    ];
    for (const [body, error] of cases) {
      const res = await authorize(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      // `null` has no key: reported as the first failing field.
      if (body !== "null") expect(((await res.json()) as { error: string }).error).toBe(error);
    }
  });

  it("rejects an unknown key", async () => {
    const res = await authorize({
      key: "TDUB-NOPE",
      fingerprint: await fingerprint("x"),
      artifact_id: "test-voice-enabled",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_key" });
  });

  it("rejects a revoked license", async () => {
    const { licenseId, licenseKey } = await seedLicense({ status: "revoked" });
    const fp = await fingerprint("revoked");
    await activate(licenseId, fp);
    await grant(licenseId, "nvidia_studio_voice");
    const res = await authorize({ key: licenseKey, fingerprint: fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "key_revoked" });
  });

  it("rejects a free-tier license even with the feature flag", async () => {
    const s = await entitled(["nvidia_studio_voice"], "free");
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "license_not_paid" });
  });

  it("rejects a device with no activation and does not activate it", async () => {
    const { licenseId, licenseKey } = await seedLicense();
    await grant(licenseId, "nvidia_studio_voice");
    const fp = await fingerprint("never-activated");
    const res = await authorize({ key: licenseKey, fingerprint: fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "device_not_activated" });
    expect(await activationSnapshot()).not.toContain(fp);
  });

  it("rejects a released activation and does not re-activate it", async () => {
    const { licenseId, licenseKey } = await seedLicense();
    await grant(licenseId, "nvidia_studio_voice");
    const fp = await fingerprint("released");
    await activate(licenseId, fp, "released");
    const before = await activationSnapshot();
    const res = await authorize({ key: licenseKey, fingerprint: fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "device_not_activated" });
    expect(await activationSnapshot()).toBe(before);
  });

  it("rejects a license without the product feature and names it", async () => {
    const s = await entitled([]);
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "feature_not_enabled", feature: "nvidia_studio_voice" });
  });

  it("rejects an unknown artifact, including prototype keys", async () => {
    const s = await entitled(["nvidia_studio_voice"]);
    for (const artifact_id of ["no-such-artifact", "constructor", "hasownproperty", "tostring"]) {
      const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id });
      expect(res.status, artifact_id).toBe(404);
      expect(await res.json()).toEqual({ error: "artifact_not_found" });
    }
  });

  it("refuses a disabled artifact even when every flag is granted", async () => {
    const s = await entitled(["nvidia_studio_voice", "nvidia_lipsync", "nvidia_restricted_eval"]);
    const unconfirmed = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-disabled" });
    expect(unconfirmed.status).toBe(403);
    expect(await unconfirmed.json()).toEqual({ error: "artifact_disabled", reason: "redistribution_unconfirmed" });
    const blocked = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-blocked" });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "artifact_disabled", reason: "blocked" });
    expect(fake.tokenCalls).toHaveLength(0);
  });

  it("restricted evaluation assets require the explicit allowlist flag", async () => {
    const productOnly = await entitled(["nvidia_studio_voice"]);
    const denied = await authorize({
      key: productOnly.key,
      fingerprint: productOnly.fp,
      artifact_id: "test-allowlist",
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "artifact_restricted" });

    const allowlistOnly = await entitled(["nvidia_restricted_eval"]);
    const noProduct = await authorize({
      key: allowlistOnly.key,
      fingerprint: allowlistOnly.fp,
      artifact_id: "test-allowlist",
    });
    expect(await noProduct.json()).toEqual({ error: "feature_not_enabled", feature: "nvidia_studio_voice" });

    const both = await entitled(["nvidia_studio_voice", "nvidia_restricted_eval"]);
    const ok = await authorize({ key: both.key, fingerprint: both.fp, artifact_id: "test-allowlist" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { parts: unknown[] }).parts).toHaveLength(2);
  });

  it("never signs an allowlisted asset that has no published blob", async () => {
    const s = await entitled(["nvidia_studio_voice", "nvidia_restricted_eval"]);
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-allowlist-unpublished" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "artifact_disabled", reason: "blocked" });
    expect(fake.tokenCalls).toHaveLength(0);
  });

  it("returns signing_unavailable with Retry-After when Entra fails", async () => {
    fake = createFakeAzure({ tokenStatus: 401 });
    vi.stubGlobal("fetch", fake.fetch);
    const s = await entitled(["nvidia_studio_voice"]);
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toEqual({ error: "signing_unavailable" });
  });

  it("returns signing_unavailable with Retry-After when Entra returns JSON null", async () => {
    fake = createFakeAzure({ tokenPayload: null });
    vi.stubGlobal("fetch", fake.fetch);
    const s = await entitled(["nvidia_studio_voice"]);
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toEqual({ error: "signing_unavailable" });
  });

  it("returns signing_unavailable with Retry-After when Azure's key response body fails", async () => {
    fake = createFakeAzure({ keyBodyError: true });
    vi.stubGlobal("fetch", fake.fetch);
    const s = await entitled(["nvidia_studio_voice"]);
    const res = await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toEqual({ error: "signing_unavailable" });
  });

  it("returns signing_unavailable when the secret binding is missing, empty or failing", async () => {
    const s = await entitled(["nvidia_studio_voice"]);
    const body = { key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" };
    const variants: Array<Partial<ActivationBindings>> = [
      { AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET: undefined },
      { AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET: { get: async () => "" } },
      {
        AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET: {
          get: async () => {
            throw new Error("store down");
          },
        },
      },
      { AZURE_STORAGE_ACCOUNT: "Not Valid" },
    ];
    for (const override of variants) {
      const res = await authorize(body, override);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "signing_unavailable" });
    }
    expect(fake.tokenCalls).toHaveLength(0);
  });
});

describe("POST /nvidia/authorize: seats", () => {
  it("never changes activations on allow or deny", async () => {
    const s = await entitled(["nvidia_studio_voice"]);
    const other = await entitled([], "free");
    const before = await activationSnapshot();
    const requests = [
      { key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" },
      { key: s.key, fingerprint: s.fp, artifact_id: "test-disabled" },
      { key: s.key, fingerprint: s.fp, artifact_id: "test-allowlist" },
      { key: s.key, fingerprint: s.fp, artifact_id: "missing" },
      { key: other.key, fingerprint: other.fp, artifact_id: "test-voice-enabled" },
      { key: s.key, fingerprint: await fingerprint("a-new-device"), artifact_id: "test-voice-enabled" },
    ];
    for (const body of requests) await authorize(body);
    expect(await activationSnapshot()).toBe(before);
  });

  it("denies a second device on a full license instead of claiming a seat", async () => {
    const { licenseId, licenseKey } = await seedLicense({ maxMachines: 1 });
    const first = await fingerprint("first-device");
    await activate(licenseId, first);
    await grant(licenseId, "nvidia_studio_voice");
    const before = await activationSnapshot();

    const second = await fingerprint("second-device");
    const denied = await authorize({ key: licenseKey, fingerprint: second, artifact_id: "test-voice-enabled" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "device_not_activated" });

    const allowed = await authorize({ key: licenseKey, fingerprint: first, artifact_id: "test-voice-enabled" });
    expect(allowed.status).toBe(200);
    expect(await activationSnapshot()).toBe(before);
  });
});

describe("POST /nvidia/authorize: logging", () => {
  it("logs neither the license key, the client secret, nor signed URLs", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const s = await entitled(["nvidia_studio_voice"]);
    const res = await app.request(
      "/nvidia/authorize",
      {
        method: "POST",
        body: JSON.stringify({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" }),
      },
      env(),
    );
    expect(res.status).toBe(200);
    fake = createFakeAzure({ tokenStatus: 401 });
    __resetAzureKeyCache();
    __resetAzureTokenCache();
    vi.stubGlobal("fetch", fake.fetch);
    await authorize({ key: s.key, fingerprint: s.fp, artifact_id: "test-voice-enabled" });
    const logged = spies
      .flatMap((spy) => spy.mock.calls)
      .map((args) => args.join(" "))
      .join("\n");
    expect(logged).not.toContain(s.key);
    expect(logged).not.toContain(FAKE_CLIENT_SECRET);
    expect(logged).not.toContain("sig=");
    expect(logged).not.toContain("blob.core.windows.net");
  });
});

describe("committed catalog", () => {
  it("keeps every artifact disabled or allowlisted until redistribution is confirmed", () => {
    for (const [id, artifact] of Object.entries(NVIDIA_CATALOG)) {
      expect(artifact.status, id).not.toBe("enabled");
    }
    expect(NVIDIA_CATALOG["afx-speaker-focus-ea"]?.status).toBe("restricted-allowlist");
    expect(NVIDIA_CATALOG["afx-speaker-focus-ea"]?.partCount).toBe(0);
  });

  it("refuses a real catalog artifact through the mounted route", async () => {
    const { default: realApp } = await import("@/activation/index");
    const s = await entitled(["nvidia_studio_voice", "nvidia_lipsync", "nvidia_restricted_eval"]);
    const res = await realApp.request(
      "/nvidia/authorize",
      {
        method: "POST",
        body: JSON.stringify({ key: s.key, fingerprint: s.fp, artifact_id: "afx-studio-voice-3.0.0-turing" }),
      },
      env(),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "artifact_disabled", reason: "redistribution_unconfirmed" });
  });
});
