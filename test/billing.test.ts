import { env } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import app from "@/index";
import { createAuth } from "@/auth";
import { provisionUser } from "@/auth/provision";
import { createDb } from "@/db/client";
import { appConfig, billingCustomers, entitlements, stripeEvents, subscriptionStates } from "@/db/schema";
import type { Bindings } from "@/types/env";

const WEBHOOK_SECRET = "whsec_test_secret";
const PORTAL = "https://portal.trackdub.com";
const jsonHeaders = { "Content-Type": "application/json", Origin: PORTAL };

const baseBindings: Bindings = {
  ...(env as unknown as Bindings),
  STRIPE_SECRET_KEY: "sk_test_123",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_ALLOWED_PRICE_IDS: "price_ok",
};

const USER = {
  email: "billing-user@example.com",
  name: "Billing User",
  password: "correct-horse-battery-staple",
};

beforeAll(async () => {
  const auth = createAuth(baseBindings);
  await provisionUser(auth, {
    email: USER.email,
    name: USER.name,
    tempPassword: USER.password,
  });
});

/** What Stripe answers when asked for a subscription. */
const stripeNow = new Map<string, unknown>();

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const id = String(input instanceof Request ? input.url : input).split("/v1/subscriptions/")[1] ?? "";
    const found = stripeNow.get(id);
    return new Response(JSON.stringify(found ?? {}), { status: found ? 200 : 500 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function sessionCookieFrom(res: Response): string | null {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return null;
  const match = /(better-auth\.session_token=[^;]+)/.exec(setCookie);
  return match ? match[1]! : null;
}

async function signIn(): Promise<string> {
  const res = await app.request(
    "/api/auth/sign-in/email",
    {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ email: USER.email, password: USER.password }),
    },
    baseBindings,
  );
  expect(res.status).toBe(200);
  return sessionCookieFrom(res)!;
}

async function userIdOf(cookie: string): Promise<string> {
  const res = await app.request("/api/auth/session", { headers: { Cookie: cookie } }, baseBindings);
  const body = (await res.json()) as { user?: { id?: string } } | null;
  return body!.user!.id!;
}

async function linkCustomer(userId: string, customerId = "cus_1"): Promise<void> {
  const db = createDb(baseBindings.DB);
  await db
    .insert(billingCustomers)
    .values({
      userId,
      stripeCustomerId: customerId,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
}

function sign(payload: string, t: number, secret = WEBHOOK_SECRET): string {
  const v1 = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

function subEvent(
  id: string,
  created: number,
  status: string,
  type = "customer.subscription.updated",
  customer = "cus_1",
  subscription = "sub_1",
): string {
  return JSON.stringify({
    id,
    type,
    created,
    data: {
      object: {
        id: subscription,
        customer,
        status,
        current_period_end: created + 1000,
        items: { data: [{ price: { id: "price_pro" } }] },
      },
    },
  });
}

async function postWebhook(
  payload: string,
  signature = sign(payload, Math.floor(Date.now() / 1000)),
  bindings: Bindings = baseBindings,
  current?: string,
) {
  // Unless told otherwise, Stripe's subscription is as the event describes it.
  const object = JSON.parse(current ?? payload).data?.object;
  if (object?.id) stripeNow.set(object.id, object);
  return app.request(
    "/api/webhooks/stripe",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": signature },
      body: payload,
    },
    bindings,
  );
}

async function setBillingEnabled(enabled: boolean): Promise<void> {
  const db = createDb(baseBindings.DB);
  await db.delete(appConfig).where(eq(appConfig.id, "global"));
  if (!enabled) return;
  await db.insert(appConfig).values({
    id: "global",
    signupMode: "invite_only",
    billingEnabled: true,
    maxActive: 10,
    maxPerDay: 100,
    queuedMaxMs: 30 * 60 * 1000,
    runningMaxMs: 2 * 60 * 60 * 1000,
    changedBy: "test",
    changedAt: new Date(),
  });
}

describe("Stripe webhook", () => {
  it("rejects bad signatures and ignores unrelated events", async () => {
    const body = subEvent("evt_sig", 1000, "active");
    const bad = await postWebhook(body, sign(body, Math.floor(Date.now() / 1000), "wrong"));
    expect(bad.status).toBe(400);
    const unrelated = JSON.stringify({ id: "evt_x", type: "charge.succeeded", created: 1, data: { object: {} } });
    const ignored = await postWebhook(unrelated);
    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe("ignored");
  });

  it("folds subscription events, dedupes, and ignores invoices", async () => {
    const cookie = await signIn();
    const userId = await userIdOf(cookie);
    await linkCustomer(userId);
    const db = createDb(baseBindings.DB);

    const active = subEvent("evt_1", 1000, "active");
    expect((await postWebhook(active)).status).toBe(200);
    let [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
    expect(row).toMatchObject({ allowsJobs: true, status: "active", plan: "price_pro" });

    const dup = await postWebhook(active);
    expect(await dup.text()).toBe("duplicate");
    [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
    expect(row?.lastEventId).toBe("evt_1");

    const deleted = subEvent("evt_2", 1010, "canceled", "customer.subscription.deleted");
    expect((await postWebhook(deleted)).status).toBe(200);
    [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
    expect(row).toMatchObject({ allowsJobs: false, status: "canceled", lastEventId: "evt_2" });

    // A newer paid invoice must not restore entitlement.
    const invoice = JSON.stringify({
      id: "evt_3",
      type: "invoice.paid",
      created: 1020,
      data: { object: { customer: "cus_1", subscription: "sub_1", lines: { data: [] } } },
    });
    const inv = await postWebhook(invoice);
    expect(await inv.text()).toBe("ignored");
    [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
    expect(row?.allowsJobs).toBe(false);
  });

  it("acknowledges an unknown customer without keeping the claim", async () => {
    const db = createDb(baseBindings.DB);
    const body = subEvent("evt_unknown", 1000, "active", "customer.subscription.updated", "cus_unknown");
    const res = await postWebhook(body);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("unknown_customer");
    const [claim] = await db
      .select()
      .from(stripeEvents)
      .where(eq(stripeEvents.id, "evt_unknown"))
      .limit(1);
    expect(claim).toBeUndefined();
  });

  it("keeps access while any of a customer's subscriptions is entitled", async () => {
    const cookie = await signIn();
    const userId = await userIdOf(cookie);
    await linkCustomer(userId);
    const db = createDb(baseBindings.DB);
    const send = async (id: string, created: number, status: string, subscription: string, currently = status) => {
      const make = (s: string) => subEvent(id, created, s, "customer.subscription.updated", "cus_1", subscription);
      expect((await postWebhook(make(status), undefined, baseBindings, make(currently))).status).toBe(200);
      const [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
      return row;
    };

    // The cancellation of B arrives before the older activation of A.
    await send("evt_b_off", 5002, "canceled", "sub_b");
    expect(await send("evt_a_on", 5000, "active", "sub_a")).toMatchObject({
      allowsJobs: true,
      subscriptionId: "sub_a",
    });
    expect(await send("evt_b_stale", 5001, "active", "sub_b", "canceled")).toMatchObject({ subscriptionId: "sub_a" });
    expect(await send("evt_a_off", 5003, "canceled", "sub_a")).toMatchObject({ allowsJobs: false });
  });

  it.each([
    ["sub_fwd", ["evt_z", "evt_a"]],
    ["sub_rev", ["evt_a", "evt_z"]],
  ])("takes Stripe's current state for same-second events (%s)", async (subscription, order) => {
    const cookie = await signIn();
    const userId = await userIdOf(cookie);
    await linkCustomer(userId);
    const db = createDb(baseBindings.DB);
    await db.delete(subscriptionStates).where(eq(subscriptionStates.userId, userId));
    await db.delete(entitlements).where(eq(entitlements.id, userId));
    const make = (id: string, status: string) =>
      subEvent(id, 7000, status, "customer.subscription.updated", "cus_1", subscription);

    for (const id of order) {
      const id2 = `${id}_${subscription}`;
      const sent = make(id2, id === "evt_z" ? "incomplete" : "active");
      expect((await postWebhook(sent, undefined, baseBindings, make(id2, "active"))).status).toBe(200);
    }

    const [row] = await db.select().from(entitlements).where(eq(entitlements.id, userId)).limit(1);
    expect(row).toMatchObject({ allowsJobs: true, status: "active" });
  });

  it("asks for a retry when Stripe can't be read", async () => {
    const cookie = await signIn();
    await linkCustomer(await userIdOf(cookie));
    const db = createDb(baseBindings.DB);
    const body = subEvent("evt_down", 8000, "active", "customer.subscription.updated", "cus_1", "sub_down");
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));

    expect((await postWebhook(body)).status).toBe(500);
    expect(await db.select().from(stripeEvents).where(eq(stripeEvents.id, "evt_down"))).toHaveLength(0);
  });

  it("reclaims a stale claimed event and asks to retry a recent claim", async () => {
    const db = createDb(baseBindings.DB);
    await linkCustomer(await userIdOf(await signIn()));
    const stale = new Date(Date.now() - 3 * 60 * 1000);
    await db.insert(stripeEvents).values({ id: "evt_stale", processedAt: stale, status: "claimed" });
    const res = await postWebhook(subEvent("evt_stale", 1000, "active"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    const [done] = await db
      .select()
      .from(stripeEvents)
      .where(eq(stripeEvents.id, "evt_stale"))
      .limit(1);
    expect(done?.status).toBe("done");

    await db
      .insert(stripeEvents)
      .values({ id: "evt_recent", processedAt: new Date(), status: "claimed" });
    const recent = await postWebhook(subEvent("evt_recent", 1000, "active"));
    expect(recent.status).toBe(503);
    expect(await recent.text()).toBe("busy");
  });
});

describe("billing checkout and portal", () => {
  it("requires authentication", async () => {
    const res = await app.request(
      "/api/billing/checkout",
      { method: "POST", headers: jsonHeaders, body: JSON.stringify({ priceId: "price_ok" }) },
      baseBindings,
    );
    expect(res.status).toBe(401);
  });

  it("rejects when billing is disabled and validates allowed prices", async () => {
    const cookie = await signIn();
    await setBillingEnabled(false);
    const disabled = await app.request(
      "/api/billing/checkout",
      {
        method: "POST",
        headers: { ...jsonHeaders, Cookie: cookie },
        body: JSON.stringify({ priceId: "price_ok" }),
      },
      baseBindings,
    );
    expect(disabled.status).toBe(403);
    expect(((await disabled.json()) as { error: { code: string } }).error.code).toBe(
      "BILLING_DISABLED",
    );

    await setBillingEnabled(true);
    const badPrice = await app.request(
      "/api/billing/checkout",
      {
        method: "POST",
        headers: { ...jsonHeaders, Cookie: cookie },
        body: JSON.stringify({ priceId: "price_evil" }),
      },
      baseBindings,
    );
    expect(badPrice.status).toBe(400);
  });

  it("reports checkout as unavailable when no price IDs are configured", async () => {
    await setBillingEnabled(true);
    const cookie = await signIn();
    const res = await app.request(
      "/api/billing/checkout",
      {
        method: "POST",
        headers: { ...jsonHeaders, Cookie: cookie },
        body: JSON.stringify({ priceId: "price_ok" }),
      },
      { ...baseBindings, STRIPE_ALLOWED_PRICE_IDS: "" },
    );
    expect(res.status).toBe(503);
  });

  it.each(["checkout", "portal"])("reports %s as unavailable when Stripe can't create the customer", async (route) => {
    await setBillingEnabled(true);
    const cookie = await signIn();
    const userId = await userIdOf(cookie);
    await createDb(baseBindings.DB).delete(billingCustomers).where(eq(billingCustomers.userId, userId));
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));

    const res = await app.request(
      `/api/billing/${route}`,
      {
        method: "POST",
        headers: { ...jsonHeaders, Cookie: cookie },
        body: JSON.stringify({ priceId: "price_ok" }),
      },
      baseBindings,
    );

    expect(res.status).toBe(503);
  });

  it("creates checkout and portal sessions using the stored Stripe customer", async () => {
    await setBillingEnabled(true);
    const cookie = await signIn();
    const userId = await userIdOf(cookie);
    const db = createDb(baseBindings.DB);
    await db.delete(billingCustomers).where(eq(billingCustomers.userId, userId));

    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.endsWith("/v1/customers")) {
        return new Response(JSON.stringify({ id: "cus_new" }), { status: 200 });
      }
      if (url.endsWith("/v1/checkout/sessions")) {
        return new Response(JSON.stringify({ url: "https://checkout.stripe.test/session" }), {
          status: 200,
        });
      }
      if (url.endsWith("/v1/billing_portal/sessions")) {
        return new Response(JSON.stringify({ url: "https://billing.stripe.test/portal" }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const checkout = await app.request(
      "/api/billing/checkout",
      {
        method: "POST",
        headers: { ...jsonHeaders, Cookie: cookie },
        body: JSON.stringify({ priceId: "price_ok" }),
      },
      baseBindings,
    );
    expect(checkout.status).toBe(200);
    expect(await checkout.json()).toEqual({ url: "https://checkout.stripe.test/session" });

    const [customer] = await db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.userId, userId))
      .limit(1);
    expect(customer?.stripeCustomerId).toBe("cus_new");

    const portal = await app.request(
      "/api/billing/portal",
      { method: "POST", headers: { ...jsonHeaders, Cookie: cookie } },
      baseBindings,
    );
    expect(portal.status).toBe(200);
    expect(await portal.json()).toEqual({ url: "https://billing.stripe.test/portal" });
    // Customer is reused for the portal session (created once).
    expect(calls.filter((u) => u.endsWith("/v1/customers"))).toHaveLength(1);
  });
});
