import { createMiddleware } from "hono/factory";
import {
  CognitoAuthError,
  getCognitoKeySet,
  verifyCognitoAdminToken,
} from "@/lib/cognito";
import { ApiError } from "@/lib/errors";
import type { AppEnv } from "@/types/env";

/**
 * Accepts `Authorization: Bearer <Cognito access token>` on admin routes.
 *
 * - Bearer present: the token must verify (RS256 signature against the user
 *   pool JWKS, issuer, expiry, token_use=access, client_id) and carry the
 *   `admin` group. Failure is 401 (bad token) or 403 (not an admin). If
 *   COGNITO_ISSUER / COGNITO_CLIENT_ID are unset the request is rejected.
 * - No Bearer header: the request passes through untouched so the existing
 *   Better Auth cookie behavior of the route keeps working until cutover.
 *   Route handlers still enforce their own session auth.
 *
 * Sets `c.var.cognitoAdmin` on success so handlers can tell the paths apart.
 */
export const cognitoAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  if (!/^Bearer\s/i.test(header)) {
    await next();
    return;
  }

  const issuer = c.env.COGNITO_ISSUER?.replace(/\/+$/, "");
  const clientId = c.env.COGNITO_CLIENT_ID;
  if (!issuer || !clientId) {
    throw ApiError.unauthorized("Bearer authentication is not configured");
  }

  const token = header.replace(/^Bearer\s+/i, "").trim();
  try {
    const claims = await verifyCognitoAdminToken(token, {
      issuer,
      clientId,
      keySet: getCognitoKeySet(issuer),
    });
    c.set("cognitoAdmin", claims);
  } catch (err) {
    if (err instanceof CognitoAuthError) {
      if (err.reason === "missing_group") throw ApiError.forbidden("Admin access required");
      throw ApiError.unauthorized("Invalid bearer token");
    }
    throw err;
  }
  await next();
});
