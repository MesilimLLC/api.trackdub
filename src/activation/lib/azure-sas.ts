import {
  SigningUnavailableError,
  getStorageAccessToken,
  systemClock,
  type AzureClock,
} from "@/activation/lib/azure-token";

/**
 * Read-only, per-blob Azure Storage user-delegation SAS, signed with Web Crypto.
 *
 * Field layout and signing: "Create a user delegation SAS" (Azure Storage REST
 * API), string-to-sign for authorization version 2020-12-06 and later, applied
 * at `sv=2022-11-02`.
 */
export const SAS_SERVICE_VERSION = "2022-11-02";
/** Lifetime of one SAS. */
export const SAS_TTL_MS = 30 * 60 * 1000;
/** `st` is backdated to tolerate clock skew. */
export const SAS_START_SKEW_MS = 5 * 60 * 1000;
/** Requested user delegation key validity (Azure allows up to 7 days). */
export const DELEGATION_KEY_VALIDITY_MS = 6 * 60 * 60 * 1000;
/** A cached key is replaced this long before it expires, so a SAS always fits. */
export const DELEGATION_KEY_REFRESH_MARGIN_MS = 30 * 60 * 1000;

export interface AzureSigningConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  account: string;
  container: string;
}

export interface UserDelegationKey {
  signedOid: string;
  signedTid: string;
  signedStart: string;
  signedExpiry: string;
  signedService: string;
  signedVersion: string;
  /** Base64 key material. */
  value: string;
}

interface CachedKey {
  key: UserDelegationKey;
  refreshAt: number;
}

const keyCache = new Map<string, CachedKey>();
const keyInFlight = new Map<string, Promise<UserDelegationKey>>();

/** Test helper: clears cached delegation keys. */
export function __resetAzureKeyCache(): void {
  keyCache.clear();
  keyInFlight.clear();
}

/** ISO 8601 UTC with second precision, as Azure expects for SAS times. */
export function formatSasTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function xmlField(xml: string, name: string): string | null {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return match?.[1] ?? null;
}

export function parseUserDelegationKey(xml: string): UserDelegationKey {
  const signedOid = xmlField(xml, "SignedOid");
  const signedTid = xmlField(xml, "SignedTid");
  const signedStart = xmlField(xml, "SignedStart");
  const signedExpiry = xmlField(xml, "SignedExpiry");
  const signedService = xmlField(xml, "SignedService");
  const signedVersion = xmlField(xml, "SignedVersion");
  const value = xmlField(xml, "Value");
  if (
    !signedOid ||
    !signedTid ||
    !signedStart ||
    !signedExpiry ||
    !signedService ||
    !signedVersion ||
    !value ||
    Number.isNaN(Date.parse(signedStart)) ||
    Number.isNaN(Date.parse(signedExpiry))
  ) {
    throw new SigningUnavailableError("User delegation key response was malformed");
  }
  if (!hasValidDelegationKeyMaterial(value)) {
    throw new SigningUnavailableError("User delegation key response was malformed");
  }
  return { signedOid, signedTid, signedStart, signedExpiry, signedService, signedVersion, value };
}

async function fetchUserDelegationKey(
  config: AzureSigningConfig,
  clock: AzureClock,
): Promise<UserDelegationKey> {
  const accessToken = await getStorageAccessToken(config, clock);
  const now = clock.now();
  const body =
    `<?xml version="1.0" encoding="utf-8"?><KeyInfo>` +
    `<Start>${formatSasTime(now - SAS_START_SKEW_MS)}</Start>` +
    `<Expiry>${formatSasTime(now + DELEGATION_KEY_VALIDITY_MS)}</Expiry></KeyInfo>`;
  let response: Response;
  try {
    response = await fetch(
      `https://${config.account}.blob.core.windows.net/?restype=service&comp=userdelegationkey`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "x-ms-version": SAS_SERVICE_VERSION,
          "content-type": "application/xml",
        },
        body,
      },
    );
  } catch {
    throw new SigningUnavailableError("User delegation key request failed");
  }
  if (!response.ok) {
    throw new SigningUnavailableError(`User delegation key request returned ${response.status}`);
  }
  let xml: string;
  try {
    xml = await response.text();
  } catch {
    throw new SigningUnavailableError("User delegation key response could not be read");
  }
  return parseUserDelegationKey(xml);
}

/** Returns a cached user delegation key, fetching one (once, shared) when needed. */
export async function getUserDelegationKey(
  config: AzureSigningConfig,
  clock: AzureClock = systemClock,
): Promise<UserDelegationKey> {
  const cacheKey = `${config.tenantId}/${config.clientId}/${config.account}`;
  const cached = keyCache.get(cacheKey);
  if (cached && clock.now() < cached.refreshAt) return cached.key;

  const pending = keyInFlight.get(cacheKey);
  if (pending) return pending;

  const request = fetchUserDelegationKey(config, clock)
    .then((key) => {
      keyCache.set(cacheKey, {
        key,
        refreshAt: Date.parse(key.signedExpiry) - DELEGATION_KEY_REFRESH_MARGIN_MS,
      });
      return key;
    })
    .finally(() => {
      keyInFlight.delete(cacheKey);
    });
  keyInFlight.set(cacheKey, request);
  return request;
}

export interface BlobSasInput {
  account: string;
  container: string;
  blob: string;
  key: UserDelegationKey;
  /** Epoch ms. */
  start: number;
  /** Epoch ms; callers pass an already-capped value. */
  expiry: number;
}

/** Exact string-to-sign for a read-only blob SAS with no optional fields. */
export function buildStringToSign(input: BlobSasInput): string {
  const { key } = input;
  return [
    "r", // signedPermissions
    formatSasTime(input.start), // signedStart
    formatSasTime(input.expiry), // signedExpiry
    `/blob/${input.account}/${input.container}/${input.blob}`, // canonicalizedResource
    key.signedOid, // signedKeyObjectId
    key.signedTid, // signedKeyTenantId
    key.signedStart, // signedKeyStart
    key.signedExpiry, // signedKeyExpiry
    key.signedService, // signedKeyService
    key.signedVersion, // signedKeyVersion
    "", // signedAuthorizedUserObjectId
    "", // signedUnauthorizedUserObjectId
    "", // signedCorrelationId
    "", // signedIP
    "https", // signedProtocol
    SAS_SERVICE_VERSION, // signedVersion
    "b", // signedResource
    "", // signedSnapshotTime
    "", // signedEncryptionScope
    "", // rscc
    "", // rscd
    "", // rsce
    "", // rscl
    "", // rsct
  ].join("\n");
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function hasValidDelegationKeyMaterial(value: string): boolean {
  try {
    const bytes = base64ToBytes(value);
    return bytes.byteLength === 32 && bytesToBase64(bytes) === value;
  } catch {
    return false;
  }
}

export async function signStringToSign(stringToSign: string, keyValueBase64: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    base64ToBytes(keyValueBase64),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(stringToSign));
  return bytesToBase64(new Uint8Array(signature));
}

/** Query string (without `?`) for a read-only blob SAS. */
export async function buildBlobSasQuery(input: BlobSasInput): Promise<string> {
  const sig = await signStringToSign(buildStringToSign(input), input.key.value);
  const params = new URLSearchParams();
  params.set("sv", SAS_SERVICE_VERSION);
  params.set("spr", "https");
  params.set("st", formatSasTime(input.start));
  params.set("se", formatSasTime(input.expiry));
  params.set("sr", "b");
  params.set("sp", "r");
  params.set("skoid", input.key.signedOid);
  params.set("sktid", input.key.signedTid);
  params.set("skt", input.key.signedStart);
  params.set("ske", input.key.signedExpiry);
  params.set("sks", input.key.signedService);
  params.set("skv", input.key.signedVersion);
  params.set("sig", sig);
  return params.toString();
}

export interface SignedBlobUrl {
  blob: string;
  url: string;
}

export interface SignedBlobSet {
  expiresAt: string;
  blobs: SignedBlobUrl[];
}

/**
 * Signs one read-only SAS URL per blob. `se` is `now + 30 min`, never beyond
 * the delegation key's own expiry.
 */
export async function signBlobUrls(
  config: AzureSigningConfig,
  blobs: readonly string[],
  clock: AzureClock = systemClock,
): Promise<SignedBlobSet> {
  const key = await getUserDelegationKey(config, clock);
  const now = clock.now();
  const keyStart = Date.parse(key.signedStart);
  const keyExpiry = Date.parse(key.signedExpiry);
  const start = Math.max(now - SAS_START_SKEW_MS, keyStart);
  const expiry = Math.min(now + SAS_TTL_MS, keyExpiry);
  const signed: SignedBlobUrl[] = [];
  for (const blob of blobs) {
    const query = await buildBlobSasQuery({
      account: config.account,
      container: config.container,
      blob,
      key,
      start,
      expiry,
    });
    const path = blob.split("/").map(encodeURIComponent).join("/");
    signed.push({
      blob,
      url: `https://${config.account}.blob.core.windows.net/${config.container}/${path}?${query}`,
    });
  }
  return { expiresAt: formatSasTime(expiry), blobs: signed };
}
