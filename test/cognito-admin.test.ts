import { beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { __setCognitoKeySet } from "@/lib/cognito";
import { cognitoAdmin } from "@/middleware/cognito-admin";
import { onError } from "@/middleware/error";
import type { AppEnv, Bindings } from "@/types/env";

const ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TEST";
const CLIENT_ID = "test-client-id";
const KID = "test-kid";

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;

const app = new Hono<AppEnv>();
app.use("/api/keys", cognitoAdmin);
app.get("/api/keys", (c) => c.json({ viaCognito: !!c.get("cognitoAdmin") }));
app.onError(onError);

const env = { COGNITO_ISSUER: ISSUER, COGNITO_CLIENT_ID: CLIENT_ID } as unknown as Bindings;

interface TokenOpts {
  key?: CryptoKey;
  issuer?: string;
  tokenUse?: string;
  groups?: string[];
  clientId?: string;
  exp?: number | string;
  alg?: string;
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
  __setCognitoKeySet(ISSUER, createLocalJWKSet({ keys: [jwk] }));
});

describe("cognitoAdmin middleware", () => {
  it("accepts a valid admin access token", async () => {
    const res = await call(await sign());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viaCognito: true });
  });

  it("passes through requests without a Bearer header (cookie flow)", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viaCognito: false });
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
