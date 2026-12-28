/**
 * Fake Azure endpoints (Entra token + user delegation key) for tests. Records
 * every call so tests can assert caching and that nothing else is contacted.
 */
export const FAKE_CLIENT_SECRET = "fake-client-secret-DO-NOT-LOG-7f3a9c";
export const FAKE_KEY_VALUE = btoa("0123456789abcdef0123456789abcdef");

export interface FakeAzureOptions {
  tokenStatus?: number;
  tokenPayload?: unknown;
  /** Delay before the token response resolves (for concurrency tests). */
  tokenDelayMs?: number;
  keyStatus?: number;
  keyValue?: string;
  /** Return successful headers with a response body stream that fails on read. */
  keyBodyError?: boolean;
  /** Delegation key lifetime relative to now, in ms. Defaults to 6 h. */
  keyLifetimeMs?: number;
  /** Delay before the key response resolves (for concurrency tests). */
  keyDelayMs?: number;
}

export interface FakeAzure {
  fetch: typeof fetch;
  tokenCalls: Array<{ url: string; body: string }>;
  keyCalls: Array<{ url: string; authorization: string | null; body: string }>;
  unexpected: string[];
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function createFakeAzure(options: FakeAzureOptions = {}): FakeAzure {
  const fake: FakeAzure = {
    tokenCalls: [],
    keyCalls: [],
    unexpected: [],
    fetch: undefined as unknown as typeof fetch,
  };
  fake.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://login.microsoftonline.com/")) {
      fake.tokenCalls.push({ url, body: String(init?.body ?? "") });
      if (options.tokenDelayMs) await new Promise((resolve) => setTimeout(resolve, options.tokenDelayMs));
      if (options.tokenStatus && options.tokenStatus !== 200) {
        return new Response(`{"error":"invalid_client","detail":"${FAKE_CLIENT_SECRET}"}`, {
          status: options.tokenStatus,
        });
      }
      if (Object.hasOwn(options, "tokenPayload")) return Response.json(options.tokenPayload);
      return Response.json({ access_token: "fake-access-token", expires_in: 3600 });
    }
    if (url.includes(".blob.core.windows.net/?restype=service&comp=userdelegationkey")) {
      const headers = new Headers(init?.headers);
      fake.keyCalls.push({
        url,
        authorization: headers.get("authorization"),
        body: String(init?.body ?? ""),
      });
      if (options.keyDelayMs) await new Promise((resolve) => setTimeout(resolve, options.keyDelayMs));
      if (options.keyStatus && options.keyStatus !== 200) {
        return new Response("<Error><Code>AuthorizationFailure</Code></Error>", { status: options.keyStatus });
      }
      if (options.keyBodyError) {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error("simulated Azure response stream failure"));
          },
        });
        return new Response(body, { status: 200 });
      }
      const now = Date.now();
      const xml =
        `<?xml version="1.0" encoding="utf-8"?><UserDelegationKey>` +
        `<SignedOid>11111111-1111-1111-1111-111111111111</SignedOid>` +
        `<SignedTid>22222222-2222-2222-2222-222222222222</SignedTid>` +
        `<SignedStart>${iso(now - 5 * 60 * 1000)}</SignedStart>` +
        `<SignedExpiry>${iso(now + (options.keyLifetimeMs ?? 6 * 60 * 60 * 1000))}</SignedExpiry>` +
        `<SignedService>b</SignedService><SignedVersion>2022-11-02</SignedVersion>` +
        `<Value>${options.keyValue ?? FAKE_KEY_VALUE}</Value></UserDelegationKey>`;
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }
    fake.unexpected.push(url);
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return fake;
}
