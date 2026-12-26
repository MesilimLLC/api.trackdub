import { Hono } from "hono";
import { and, eq, lte, ne, sql } from "drizzle-orm";
import { createDb } from "@/db/client";
import { billingCustomers, entitlements, stripeEvents, subscriptionStates } from "@/db/schema";
import { reduceEntitlement, verifyStripeSignature, type Entitlement } from "@/domain/billing";
import { mapStripeEvent, SIGNATURE_TOLERANCE_SEC, type MappedEvent } from "@/domain/stripeWebhook";
import { logger } from "@/lib/logger";
import { StripeClient } from "@/lib/stripe";
import type { AppEnv } from "@/types/env";

/**
 * Inbound webhooks. Stripe is the only producer; the signature (verified over
 * the exact raw body) is the gate, so no session auth is required.
 */
export const webhooks = new Hono<AppEnv>();

/** A claimed event whose processing did not finish can be reclaimed after this. */
const CLAIM_LEASE_MS = 2 * 60 * 1000;

type Db = ReturnType<typeof createDb>;

/** `busy`: another delivery holds an unfinished claim, so Stripe has to try again later. */
type Claim = "acquired" | "done" | "busy";

async function claimEvent(db: Db, eventId: string, now: Date): Promise<Claim> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await db.insert(stripeEvents).values({ id: eventId, processedAt: now, status: "claimed" });
      return "acquired";
    } catch {
      // Unique constraint: inspect the existing claim/processed row below.
    }
    const [row] = await db
      .select()
      .from(stripeEvents)
      .where(eq(stripeEvents.id, eventId))
      .limit(1);
    if (!row) continue; // released between insert and read; retry the insert
    if (row.status === "done") return "done";
    const age = now.getTime() - row.processedAt.getTime();
    if (!Number.isFinite(age) || age < CLAIM_LEASE_MS) return "busy";
    const taken = await db
      .update(stripeEvents)
      .set({ processedAt: now, status: "claimed" })
      .where(
        and(
          eq(stripeEvents.id, eventId),
          eq(stripeEvents.processedAt, row.processedAt),
          ne(stripeEvents.status, "done"),
        ),
      )
      .returning();
    return taken.length > 0 ? "acquired" : "busy";
  }
  return "busy";
}

/** `next` is what Stripe says now, so it replaces anything from the same second or earlier. */
async function saveSubscription(db: Db, userId: string, next: Entitlement): Promise<void> {
  const values = {
    userId,
    plan: next.plan,
    allowsJobs: next.allowsJobs,
    periodEnd: next.periodEnd !== undefined ? new Date(next.periodEnd * 1000) : null,
    lastEventCreated: next.lastEventCreated,
    lastEventId: next.lastEventId,
    status: next.status,
    updatedAt: new Date(),
  };
  await db
    .insert(subscriptionStates)
    .values({ subscriptionId: next.subscriptionId, ...values })
    .onConflictDoUpdate({
      target: subscriptionStates.subscriptionId,
      set: values,
      setWhere: lte(subscriptionStates.lastEventCreated, next.lastEventCreated),
    });
}

/**
 * Sets the user's entitlement from their subscriptions: an entitled one wins, then the latest.
 * One statement, so concurrent events for different subscriptions can't leave a stale result.
 */
async function refreshEntitlement(db: Db, userId: string): Promise<void> {
  const now = Date.now();
  await db.run(sql`
    insert into ${entitlements}
      (id, user_id, plan, allows_jobs, period_end, last_event_created, last_event_id, subscription_id, status, created_at, updated_at)
    select user_id, user_id, plan, allows_jobs, period_end, last_event_created, last_event_id, subscription_id, status, ${now}, ${now}
    from ${subscriptionStates}
    where ${subscriptionStates.userId} = ${userId}
    order by allows_jobs desc, last_event_created desc, last_event_id desc
    limit 1
    on conflict (id) do update set
      plan = excluded.plan,
      allows_jobs = excluded.allows_jobs,
      period_end = excluded.period_end,
      last_event_created = excluded.last_event_created,
      last_event_id = excluded.last_event_id,
      subscription_id = excluded.subscription_id,
      status = excluded.status,
      updated_at = excluded.updated_at
  `);
}

/** Events don't arrive in order, and same-second ones can't be ordered at all, so this asks Stripe. */
async function syncSubscription(db: Db, apiKey: string, userId: string, { event }: MappedEvent) {
  const { id, created, subscriptionId } = event;
  const object = await new StripeClient(apiKey).getSubscription(subscriptionId);
  const current = mapStripeEvent({ id, created, type: "customer.subscription.updated", data: { object } });
  if (!current) throw new Error("unreadable_subscription");
  const state = reduceEntitlement(undefined, { ...current.event, plan: current.event.plan ?? "" });
  await saveSubscription(db, userId, state);
}

/** Drops an unfinished claim so a redelivery of the event is processed. */
async function releaseClaim(db: Db, eventId: string): Promise<void> {
  await db
    .delete(stripeEvents)
    .where(and(eq(stripeEvents.id, eventId), eq(stripeEvents.status, "claimed")));
}

webhooks.post("/stripe", async (c) => {
  const secret = (c.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  const apiKey = (c.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!secret || !apiKey) return c.text("webhook_not_configured", 503);

  // The signature covers the exact raw bytes, so never re-serialize.
  const rawBody = await c.req.text();
  const signature = c.req.header("stripe-signature");
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !signature ||
    !verifyStripeSignature(rawBody, signature, secret, nowSec, SIGNATURE_TOLERANCE_SEC)
  ) {
    return c.text("invalid_signature", 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.text("invalid_payload", 400);
  }
  const mapped = mapStripeEvent(parsed);
  if (!mapped) return c.text("ignored", 200);

  const db = createDb(c.env.DB);
  const eventId = mapped.event.id;
  const now = new Date(nowSec * 1000);
  const claim = await claimEvent(db, eventId, now);
  if (claim === "done") return c.text("duplicate", 200);
  if (claim === "busy") return c.text("busy", 503);

  try {
    const [customer] = await db
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.stripeCustomerId, mapped.customerId))
      .limit(1);
    if (!customer) {
      // Redelivery can't fix a customer this database doesn't know, so acknowledge it.
      logger.warn("stripe webhook unknown customer", { requestId: c.get("requestId"), eventId });
      await releaseClaim(db, eventId);
      return c.text("unknown_customer", 200);
    }
    await syncSubscription(db, apiKey, customer.userId, mapped);
    // Also on a stale event, so a retry completes a refresh that failed.
    await refreshEntitlement(db, customer.userId);
    await db.update(stripeEvents).set({ status: "done" }).where(eq(stripeEvents.id, eventId));
    return c.text("ok", 200);
  } catch (err) {
    logger.warn("stripe webhook failed", {
      requestId: c.get("requestId"),
      eventId,
      message: err instanceof Error ? err.message : "error",
    });
    try {
      await releaseClaim(db, eventId);
    } catch {
      logger.warn("stripe webhook release failed", {
        requestId: c.get("requestId"),
        eventId,
      });
    }
    return c.text("retry", 500);
  }
});
