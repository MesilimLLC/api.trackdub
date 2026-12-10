import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { cognitoAdmin, createCognitoOrSessionGuard } from "@/middleware/cognito-admin";
import { ApiError } from "@/lib/errors";
import { loadCognitoConfig, ConfigError } from "@/config/env";

import { onError } from "@/middleware/error";
import type { AppEnv, Bindings } from "@/types/env";

// Stand-in for the Better Auth session guard: a "session" cookie means signed in.
const fakeSessionGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.req.header("cookie")?.includes("session=ok")) throw ApiError.unauthorized();
  await next();
});
const ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TEST";
const UNAVAILABLE_ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_DOWN";
const CLIENT_ID = "test-client-id";
const KID = "test-kid";

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;

const app = new Hono<AppEnv>();
app.use("/api/keys", cognitoAdmin);
app.get("/api/keys", (c) => c.json({ viaCognito: !!c.get("cognitoAdmin") }));
app.onError(onError);

// Mounted the way src/index.ts mounts the admin prefixes.
const guarded = new Hono<AppEnv>();
guarded.use("/api/users/*", createCognitoOrSessionGuard(fakeSessionGuard));
guarded.get("/api/users", (c) => c.json({ viaCognito: !!c.get("cognitoAdmin") }));
guarded.get("/api/users/:id", (c) => c.json({ id: c.req.param("id") }));
guarded.onError(onError);
const env = { COGNITO_ISSUER: ISSUER, COGNITO_CLIENT_ID: CLIENT_ID } as unknown as Bindings;

interface TokenOpts {
  key?: CryptoKey;
  issuer?: string;
  tokenUse?: string;
  groups?: string[];
  clientId?: string;
  exp?: number | string;
}

async function sign(o: TokenOpts = {}): Promise<string> {
  const jwt = new SignJWT({
    token_use: o.tokenUse ?? "access",
    client_id: o.clientId ?? CLIENT_ID,
    "cognito:groups": o.groups ?? ["admin"],
  })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setSubject("user-1")
    .setIssuer(o.issuer ?? ISSUER)
    .setIssuedAt()
    .setExpirationTime(o.exp ?? "5m");
  return jwt.sign(o.key ?? privateKey);
}

function call(token?: string) {
  return app.request(
    "/api/keys",
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
    env,
  );
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${ISSUER}/.well-known/jwks.json`) {
      return Promise.resolve(Response.json({ keys: [jwk] }));
    }
    return Promise.reject(new TypeError("Unexpected or unavailable test JWKS URL"));
  });
});

afterAll(() => vi.unstubAllGlobals());

describe("cognitoAdmin middleware", () => {
  it("does not export a production key-set mutator", async () => {
    const module = await vi.importActual<typeof import("@/lib/cognito")>("@/lib/cognito");
    expect(module).not.toHaveProperty("__setCognitoKeySet");
  });


  it("accepts a valid admin access token", async () => {
    const res = await call(await sign());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viaCognito: true });
  });

  it("returns 503, not 401, when the JWKS cannot be fetched", async () => {
    const token = await sign({ issuer: UNAVAILABLE_ISSUER });
    const res = await app.request(
      "/api/keys",
      { headers: { Authorization: `Bearer ${token}` } },
      { COGNITO_ISSUER: UNAVAILABLE_ISSUER, COGNITO_CLIENT_ID: CLIENT_ID } as unknown as Bindings,
    );
    expect(res.status).toBe(503);
  });

  it("rejects an expired token", async () => {
    const res = await call(await sign({ exp: Math.floor(Date.now() / 1000) - 60 }));
    expect(res.status).toBe(401);
  });

  it("rejects a wrong issuer", async () => {
    const res = await call(await sign({ issuer: "https://evil.example.com/pool" }));
    expect(res.status).toBe(401);
  });

  it("rejects a token without the admin group", async () => {
    const res = await call(await sign({ groups: ["user"] }));
    expect(res.status).toBe(403);
  });

  it("rejects an id token (wrong token_use)", async () => {
    const res = await call(await sign({ tokenUse: "id" }));
    expect(res.status).toBe(401);
  });

  it("rejects a wrong client_id", async () => {
    const res = await call(await sign({ clientId: "other-client" }));
    expect(res.status).toBe(401);
  });

  it("rejects a token signed by an unknown key", async () => {
    const res = await call(await sign({ key: otherPrivateKey }));
    expect(res.status).toBe(401);
  });

  it("rejects alg=none / unsigned tokens", async () => {
    const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
    const token = `${b64({ alg: "none", kid: KID })}.${b64({
      iss: ISSUER,
      sub: "x",
      exp: Math.floor(Date.now() / 1000) + 300,
      token_use: "access",
      client_id: CLIENT_ID,
      "cognito:groups": ["admin"],
    })}.`;
    expect((await call(token)).status).toBe(401);
  });

  it("rejects Bearer when Cognito is not configured", async () => {
    const res = await app.request(
      "/api/keys",
      { headers: { Authorization: `Bearer ${await sign()}` } },
      {} as unknown as Bindings,
    );
    expect(res.status).toBe(401);
  });
});


describe("requireCognitoOrSession (admin prefixes)", () => {
  const get = (path: string, headers: Record<string, string> = {}) =>
    guarded.request(path, { headers }, env);

  it("rejects anonymous requests on the bare prefix and sub-paths", async () => {
    expect((await get("/api/users")).status).toBe(401);
    expect((await get("/api/users/42")).status).toBe(401);
  });

  it("accepts a valid session cookie", async () => {
    const res = await get("/api/users", { cookie: "session=ok" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viaCognito: false });
  });

  it("accepts a valid admin Bearer token", async () => {
    const res = await get("/api/users/42", { Authorization: `Bearer ${await sign()}` });
    expect(res.status).toBe(200);
  });

  it("does not let a cookie rescue an invalid Bearer token", async () => {
    const res = await get("/api/users", {
      Authorization: `Bearer ${await sign({ key: otherPrivateKey })}`,
      cookie: "session=ok",
    });
    expect(res.status).toBe(401);
  });
});

describe("loadCognitoConfig", () => {
  it("is disabled when both vars are unset or empty", () => {
    expect(loadCognitoConfig({})).toBeNull();
    expect(loadCognitoConfig({ COGNITO_ISSUER: "", COGNITO_CLIENT_ID: "" })).toBeNull();
  });

  it("normalizes a trailing slash on the issuer", () => {
    expect(loadCognitoConfig({ COGNITO_ISSUER: `${ISSUER}/`, COGNITO_CLIENT_ID: CLIENT_ID })).toEqual({
      issuer: ISSUER,
      clientId: CLIENT_ID,
    });
  });

  it("rejects a half-configured or non-https setup", () => {
    expect(() => loadCognitoConfig({ COGNITO_ISSUER: ISSUER })).toThrow(ConfigError);
    expect(() => loadCognitoConfig({ COGNITO_CLIENT_ID: CLIENT_ID })).toThrow(ConfigError);
    expect(() =>
      loadCognitoConfig({ COGNITO_ISSUER: "http://example.com/pool", COGNITO_CLIENT_ID: CLIENT_ID }),
    ).toThrow(ConfigError);
  });
});
