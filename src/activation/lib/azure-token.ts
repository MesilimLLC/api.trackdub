/**
 * Entra ID OAuth 2.0 client-credentials token for Azure Storage.
 *
 * The client secret is read by the caller from the Secrets Store binding at
 * signing time and passed in; it is never stored in module state, logged, or
 * included in an error message. Only the short-lived access token is cached.
 */
export class SigningUnavailableError extends Error {
  constructor(message = "signing unavailable") {
    super(message);
    this.name = "SigningUnavailableError";
  }
}

export interface AzureTokenConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface AzureClock {
  now(): number;
}

export const systemClock: AzureClock = { now: () => Date.now() };

const STORAGE_SCOPE = "https://storage.azure.com/.default";
/** Refresh this long before the token actually expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface CachedToken {
  value: string;
  refreshAt: number;
}

const tokenCache = new Map<string, CachedToken>();
const tokenInFlight = new Map<string, Promise<string>>();

/** Test helper: clears cached access tokens. */
export function __resetAzureTokenCache(): void {
  tokenCache.clear();
  tokenInFlight.clear();
}

export async function getStorageAccessToken(
  config: AzureTokenConfig,
  clock: AzureClock = systemClock,
): Promise<string> {
  const cacheKey = `${config.tenantId}/${config.clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && clock.now() < cached.refreshAt) return cached.value;

  const pending = tokenInFlight.get(cacheKey);
  if (pending) return pending;

  const request = fetchStorageAccessToken(config, clock, cacheKey).finally(() => {
    tokenInFlight.delete(cacheKey);
  });
  tokenInFlight.set(cacheKey, request);
  return request;
}

async function fetchStorageAccessToken(
  config: AzureTokenConfig,
  clock: AzureClock,
  cacheKey: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.clientId,
          client_secret: config.clientSecret,
          scope: STORAGE_SCOPE,
        }),
      },
    );
  } catch {
    throw new SigningUnavailableError("Entra token request failed");
  }
  if (!response.ok) {
    throw new SigningUnavailableError(`Entra token request returned ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new SigningUnavailableError("Entra token response was not JSON");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new SigningUnavailableError("Entra token response was malformed");
  }
  const tokenPayload = payload as { access_token?: unknown; expires_in?: unknown };
  const token = tokenPayload.access_token;
  const expiresIn = Number(tokenPayload.expires_in);
  if (typeof token !== "string" || token.length === 0 || !Number.isFinite(expiresIn)) {
    throw new SigningUnavailableError("Entra token response was malformed");
  }
  tokenCache.set(cacheKey, {
    value: token,
    refreshAt: clock.now() + expiresIn * 1000 - TOKEN_REFRESH_MARGIN_MS,
  });
  return token;
}
