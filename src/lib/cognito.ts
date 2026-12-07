import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

/**
 * Cognito access-token verification for the admin routes. Independent of
 * Better Auth: it only needs the user pool issuer and app client id.
 */

export const COGNITO_ADMIN_GROUP = "admin";

export type CognitoFailure =
  | "invalid_token"
  | "expired"
  | "wrong_issuer"
  | "wrong_token_use"
  | "wrong_client"
  | "missing_group"
  /** JWKS could not be fetched or parsed: an upstream availability problem, not a bad token. */
  | "jwks_unavailable";

export class CognitoAuthError extends Error {
  readonly reason: CognitoFailure;
  constructor(reason: CognitoFailure, message: string) {
    super(message);
    this.name = "CognitoAuthError";
    this.reason = reason;
  }
}

export interface CognitoClaims extends JWTPayload {
  sub: string;
  token_use: "access";
  client_id: string;
  "cognito:groups": string[];
}

export interface VerifyOptions {
  issuer: string;
  clientId: string;
  keySet: JWTVerifyGetKey;
  /** Override for tests. */
  currentDate?: Date;
}

const keySetCache = new Map<string, JWTVerifyGetKey>();

/** JWKS resolver for an issuer, cached per isolate (jose also caches keys). */
export function getCognitoKeySet(issuer: string): JWTVerifyGetKey {
  let keySet = keySetCache.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
      cooldownDuration: 30_000,
      cacheMaxAge: 3_600_000,
    });
    keySetCache.set(issuer, keySet);
  }
  return keySet;
}

/** Test helper. */
export function __setCognitoKeySet(issuer: string, keySet: JWTVerifyGetKey | null): void {
  if (keySet) keySetCache.set(issuer, keySet);
  else keySetCache.delete(issuer);
}

/**
/**
 * True when verification failed because the JWKS could not be retrieved
 * (timeout, non-200, malformed set, network error) rather than because the
 * token itself is bad. Token-level JOSE errors (bad signature, unknown kid,
 * malformed JWS) keep their own codes and stay `invalid_token`.
 */
function isJwksUnavailable(err: unknown): boolean {
  if (err instanceof joseErrors.JWKSTimeout) return true;
  if (err instanceof joseErrors.JWKSInvalid) return true;
  if (err instanceof joseErrors.JOSEError) return err.code === "ERR_JOSE_GENERIC";
  // Not a JOSE error at all: a fetch/network failure surfaced by the resolver.
  return true;
}

/**
 * Verifies signature (RS256 only), issuer, expiry, `token_use=access`,
 * `client_id`, and membership of the `admin` group.
 */
export async function verifyCognitoAdminToken(
  token: string,
  options: VerifyOptions,
): Promise<CognitoClaims> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, options.keySet, {
      algorithms: ["RS256"],
      issuer: options.issuer,
      currentDate: options.currentDate,
      requiredClaims: ["exp", "sub"],
    }));
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) {
      throw new CognitoAuthError("expired", "Token expired");
    }
    if (err instanceof joseErrors.JWTClaimValidationFailed && err.claim === "iss") {
      throw new CognitoAuthError("wrong_issuer", "Token issuer mismatch");
    }
    if (isJwksUnavailable(err)) {
      throw new CognitoAuthError("jwks_unavailable", "Signing keys unavailable");
    }
    throw new CognitoAuthError("invalid_token", "Invalid token");
  }

  if (payload["token_use"] !== "access") {
    throw new CognitoAuthError("wrong_token_use", "Not an access token");
  }
  if (payload["client_id"] !== options.clientId) {
    throw new CognitoAuthError("wrong_client", "Token client mismatch");
  }
  const groups = payload["cognito:groups"];
  if (!Array.isArray(groups) || !groups.includes(COGNITO_ADMIN_GROUP)) {
    throw new CognitoAuthError("missing_group", "Admin group required");
  }
  return payload as CognitoClaims;
}
