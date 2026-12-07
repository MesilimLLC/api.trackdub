import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { ConfigError, loadCognitoConfig } from "@/config/env";
import {
  CognitoAuthError,
  getCognitoKeySet,
  verifyCognitoAdminToken,
} from "@/lib/cognito";
import { ApiError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { requireAuth } from "@/middleware/auth";
import type { AppEnv } from "@/types/env";

const BEARER = /^Bearer\s/i;

function hasBearer(c: Context<AppEnv>): boolean {
  return BEARER.test(c.req.header("authorization") ?? "");
}

function reject(c: Context<AppEnv>, reason: string): void {
  logger.warn("cognito bearer rejected", {
    requestId: c.get("requestId"),
    method: c.req.method,
    path: c.req.path,
    reason,
  });
}

/**
 * Requires `Authorization: Bearer <Cognito access token>` carrying the `admin`
 * group. Verifies the RS256 signature against the user pool JWKS, issuer,
 * expiry, token_use=access and client_id.
 *
 * - 401: missing/invalid token, or Cognito is not configured.
 * - 403: valid token without the `admin` group.
 * - 503: the JWKS could not be fetched (upstream problem, not a bad token).
 *
 * Sets `c.var.cognitoAdmin` on success.
 */
export const cognitoAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!hasBearer(c)) {
    reject(c, "missing_bearer");
    throw ApiError.unauthorized();
  }

  let config;
  try {
    config = loadCognitoConfig(c.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error("cognito configuration invalid", {
        requestId: c.get("requestId"),
        message: err.message,
      });
      throw ApiError.internal();
    }
    throw err;
  }
  if (!config) {
    reject(c, "not_configured");
    throw ApiError.unauthorized("Bearer authentication is not configured");
  }

  const token = (c.req.header("authorization") ?? "").replace(BEARER, "").trim();
  try {
    const claims = await verifyCognitoAdminToken(token, {
      issuer: config.issuer,
      clientId: config.clientId,
      keySet: getCognitoKeySet(config.issuer),
    });
    c.set("cognitoAdmin", claims);
  } catch (err) {
    if (err instanceof CognitoAuthError) {
      reject(c, err.reason);
      if (err.reason === "missing_group") throw ApiError.forbidden("Admin access required");
      if (err.reason === "jwks_unavailable") {
        throw ApiError.serviceUnavailable("Authentication temporarily unavailable");
      }
      throw ApiError.unauthorized("Invalid bearer token");
    }
    throw err;
  }
  await next();
});

/**
 * Guard for the admin route prefixes. Fails closed: the request needs either a
 * verified Cognito admin Bearer token or a valid Better Auth session (cookie).
 * A request that presents a Bearer header is judged on that token alone, so a
 * bad token is never rescued by a cookie.
 */
export function createCognitoOrSessionGuard(sessionGuard: MiddlewareHandler<AppEnv>) {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (hasBearer(c)) return cognitoAdmin(c, next);
    return sessionGuard(c, next);
  });
}

export const requireCognitoOrSession = createCognitoOrSessionGuard(requireAuth);
