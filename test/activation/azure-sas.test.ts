import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SAS_TTL_MS,
  __resetAzureKeyCache,
  buildBlobSasQuery,
  buildStringToSign,
  parseUserDelegationKey,
  signBlobUrls,
  type AzureSigningConfig,
  type UserDelegationKey,
} from "@/activation/lib/azure-sas";
import {
  SigningUnavailableError,
  __resetAzureTokenCache,
  getStorageAccessToken,
} from "@/activation/lib/azure-token";
import { FAKE_CLIENT_SECRET, FAKE_KEY_VALUE, createFakeAzure } from "./azure-fake";

const config: AzureSigningConfig = {
  tenantId: "95f4ac08-65b5-49f3-97b3-b742184acaac",
  clientId: "f12c8096-5577-4010-84f2-cfcd1f474bcb",
  clientSecret: FAKE_CLIENT_SECRET,
  account: "sttd242dkfedvehtze",
  container: "nvidia-restricted",
};

const fixedKey: UserDelegationKey = {
  signedOid: "11111111-1111-1111-1111-111111111111",
  signedTid: "22222222-2222-2222-2222-222222222222",
  signedStart: "2026-01-01T00:00:00Z",
  signedExpiry: "2026-01-01T06:00:00Z",
  signedService: "b",
  signedVersion: "2022-11-02",
  value: FAKE_KEY_VALUE,
};
const start = Date.parse("2026-01-01T00:10:00Z");
const expiry = Date.parse("2026-01-01T00:40:00Z");
const blob = "afx/3.0.0/turing.zip.part001";

/**
 * Microsoft's documented string-to-sign for a user delegation SAS (version
 * 2020-12-06 and later), written out field by field. 24 fields joined by "\n".
 */
const documentedStringToSign = [
  "r", // signedPermissions
  "2026-01-01T00:10:00Z", // signedStart
  "2026-01-01T00:40:00Z", // signedExpiry
  "/blob/sttd242dkfedvehtze/nvidia-restricted/afx/3.0.0/turing.zip.part001", // canonicalizedResource
  "11111111-1111-1111-1111-111111111111", // signedKeyObjectId
  "22222222-2222-2222-2222-222222222222", // signedKeyTenantId
  "2026-01-01T00:00:00Z", // signedKeyStart
  "2026-01-01T06:00:00Z", // signedKeyExpiry
  "b", // signedKeyService
  "2022-11-02", // signedKeyVersion
  "", // signedAuthorizedUserObjectId
  "", // signedUnauthorizedUserObjectId
  "", // signedCorrelationId
  "", // signedIP
  "https", // signedProtocol
  "2022-11-02", // signedVersion
  "b", // signedResource
  "", // signedSnapshotTime
  "", // signedEncryptionScope
  "", // rscc
  "", // rscd
  "", // rsce
  "", // rscl
  "", // rsct
].join("\n");

describe("user delegation SAS signing", () => {
  beforeEach(() => {
    __resetAzureKeyCache();
    __resetAzureTokenCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("builds Azure's documented string-to-sign", () => {
    const stringToSign = buildStringToSign({
      account: config.account,
      container: config.container,
      blob,
      key: fixedKey,
      start,
      expiry,
    });
    expect(stringToSign).toBe(documentedStringToSign);
    expect(stringToSign.split("\n")).toHaveLength(24);
  });

  it("signs with HMAC-SHA256 over the delegation key bytes (independent node:crypto vector)", async () => {
    const expectedSig = createHmac("sha256", Buffer.from(FAKE_KEY_VALUE, "base64"))
      .update(documentedStringToSign, "utf8")
      .digest("base64");
    const query = new URLSearchParams(
      await buildBlobSasQuery({
        account: config.account,
        container: config.container,
        blob,
        key: fixedKey,
        start,
        expiry,
      }),
    );
    expect(query.get("sig")).toBe(expectedSig);
    expect(Object.fromEntries([...query].filter(([name]) => name !== "sig"))).toEqual({
      sv: "2022-11-02",
      spr: "https",
      st: "2026-01-01T00:10:00Z",
      se: "2026-01-01T00:40:00Z",
      sr: "b",
      sp: "r",
      skoid: fixedKey.signedOid,
      sktid: fixedKey.signedTid,
      skt: fixedKey.signedStart,
      ske: fixedKey.signedExpiry,
      sks: "b",
      skv: "2022-11-02",
    });
  });

  it("requests a delegation key with a bearer token and caps se at the key expiry", async () => {
    const fake = createFakeAzure({ keyLifetimeMs: 10 * 60 * 1000 });
    vi.stubGlobal("fetch", fake.fetch);
    const before = Date.now();
    const signed = await signBlobUrls(config, [blob]);
    expect(fake.keyCalls[0]?.authorization).toBe("Bearer fake-access-token");
    expect(fake.keyCalls[0]?.body).toContain("<KeyInfo>");
    const se = new URL(signed.blobs[0]?.url as string).searchParams.get("se") as string;
    // Key lives 10 minutes, shorter than the 30 minute SAS TTL.
    expect(Date.parse(se)).toBeLessThanOrEqual(before + 10 * 60 * 1000 + 1000);
    expect(Date.parse(se)).toBeLessThan(before + SAS_TTL_MS);
    expect(signed.expiresAt).toBe(se);
  });

  it("uses now + 30 minutes when the key outlives it", async () => {
    const fake = createFakeAzure();
    vi.stubGlobal("fetch", fake.fetch);
    const before = Date.now();
    const signed = await signBlobUrls(config, [blob, `${blob}x`]);
    const exp = Date.parse(signed.expiresAt);
    expect(exp).toBeGreaterThanOrEqual(before + SAS_TTL_MS - 1000);
    expect(exp).toBeLessThanOrEqual(Date.now() + SAS_TTL_MS);
    expect(signed.blobs).toHaveLength(2);
  });

  it("caches the token and the delegation key across authorizations", async () => {
    const fake = createFakeAzure();
    vi.stubGlobal("fetch", fake.fetch);
    for (let i = 0; i < 5; i++) await signBlobUrls(config, [blob]);
    expect(fake.tokenCalls).toHaveLength(1);
    expect(fake.keyCalls).toHaveLength(1);
    expect(fake.unexpected).toEqual([]);
  });

  it("refreshes a delegation key that is within 30 minutes of expiry", async () => {
    const fake = createFakeAzure({ keyLifetimeMs: 20 * 60 * 1000 });
    vi.stubGlobal("fetch", fake.fetch);
    await signBlobUrls(config, [blob]);
    await signBlobUrls(config, [blob]);
    expect(fake.keyCalls).toHaveLength(2);
  });

  it("shares one key request between concurrent callers", async () => {
    const fake = createFakeAzure({ keyDelayMs: 20 });
    vi.stubGlobal("fetch", fake.fetch);
    await Promise.all([1, 2, 3, 4].map(() => signBlobUrls(config, [blob])));
    expect(fake.keyCalls).toHaveLength(1);
    expect(fake.tokenCalls).toHaveLength(1);
  });

  it("shares one Entra token request between concurrent callers", async () => {
    const fake = createFakeAzure({ tokenDelayMs: 20 });
    vi.stubGlobal("fetch", fake.fetch);
    await Promise.all([1, 2, 3, 4].map(() => getStorageAccessToken(config)));
    expect(fake.tokenCalls).toHaveLength(1);
  });

  it("maps an Entra failure to SigningUnavailableError without leaking the response body or secret", async () => {
    const fake = createFakeAzure({ tokenStatus: 401 });
    vi.stubGlobal("fetch", fake.fetch);
    const error = await signBlobUrls(config, [blob]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SigningUnavailableError);
    expect(String((error as Error).message)).not.toContain(FAKE_CLIENT_SECRET);
    expect(String((error as Error).message)).not.toContain("invalid_client");
  });

  it("maps a delegation key failure and a malformed key to SigningUnavailableError", async () => {
    vi.stubGlobal("fetch", createFakeAzure({ keyStatus: 403 }).fetch);
    await expect(signBlobUrls(config, [blob])).rejects.toBeInstanceOf(SigningUnavailableError);
    expect(() => parseUserDelegationKey("<UserDelegationKey></UserDelegationKey>")).toThrow(
      SigningUnavailableError,
    );
  });

  it("does not cache a delegation key with malformed key material", async () => {
    const malformed = createFakeAzure({ keyValue: "not-base64!" });
    vi.stubGlobal("fetch", malformed.fetch);
    await expect(signBlobUrls(config, [blob])).rejects.toBeInstanceOf(SigningUnavailableError);

    const fake = createFakeAzure();
    vi.stubGlobal("fetch", fake.fetch);
    await expect(signBlobUrls(config, [blob])).resolves.toBeDefined();
    expect(fake.keyCalls).toHaveLength(1);
  });

  it("maps an Azure response body stream failure to SigningUnavailableError", async () => {
    const fake = createFakeAzure({ keyBodyError: true });
    vi.stubGlobal("fetch", fake.fetch);
    await expect(signBlobUrls(config, [blob])).rejects.toBeInstanceOf(SigningUnavailableError);
  });

  it("never logs the client secret", async () => {
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "info"),
    ];
    vi.stubGlobal("fetch", createFakeAzure({ tokenStatus: 401 }).fetch);
    await signBlobUrls(config, [blob]).catch(() => undefined);
    vi.stubGlobal("fetch", createFakeAzure().fetch);
    __resetAzureTokenCache();
    await signBlobUrls(config, [blob]);
    const logged = spies.flatMap((spy) => spy.mock.calls).map((args) => args.join(" "));
    expect(logged.join("\n")).not.toContain(FAKE_CLIENT_SECRET);
  });
});
