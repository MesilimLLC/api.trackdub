import { Hono } from "hono";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { createDb } from "@/db/client";
import { appConfig, billingCustomers } from "@/db/schema";
import { checkoutPriceAllowed } from "@/domain/billing";
import { loadConfig } from "@/config/env";
import { ApiError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { StripeApiError, StripeClient } from "@/lib/stripe";
import { requireAuth } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/env";

/**
 * Billing endpoints: Stripe Checkout and billing portal session creation.
 * Billing must be enabled via the app_config row (id="global", billingEnabled).
 */
export const billing = new Hono<AppEnv>();

billing.use("*", requireAuth);

const checkoutSchema = z.object({
  priceId: z.string().trim().min(1).max(200),
});

function stripeDeps(env: AppEnv["Bindings"]) {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  if (!secretKey) throw ApiError.serviceUnavailable("Billing is not configured");
  const allowedPriceIds = (env.STRIPE_ALLOWED_PRICE_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const portalOrigin = loadConfig(env).public.PORTAL_ORIGIN.replace(/\/+$/, "");
  return { stripe: new StripeClient(secretKey), allowedPriceIds, portalOrigin };
}

async function requireBillingEnabled(db: ReturnType<typeof createDb>): Promise<void> {
  const [row] = await db.select().from(appConfig).where(eq(appConfig.id, "global")).limit(1);
  if (!row?.billingEnabled) {
    throw new ApiError(403, "BILLING_DISABLED", "Billing is not enabled.");
  }
}

async function ensureCustomer(
  db: ReturnType<typeof createDb>,
  stripe: StripeClient,
  user: { id: string; email: string },
): Promise<string> {
  const [existing] = await db
    .select()
    .from(billingCustomers)
    .where(eq(billingCustomers.userId, user.id))
    .limit(1);
  if (existing) return existing.stripeCustomerId;

  // The Stripe adapter keys customer creation on the sub, so concurrent callers
  // resolve to the same Stripe customer even before this conditional insert.
  const created = await stripe.ensureCustomer(user.id, user.email);
  const now = new Date();
  await db
    .insert(billingCustomers)
    .values({
      userId: user.id,
      stripeCustomerId: created,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  const [winner] = await db
    .select()
    .from(billingCustomers)
    .where(eq(billingCustomers.userId, user.id))
    .limit(1);
  if (!winner) throw new ApiError(502, "BILLING_ERROR", "Could not store billing customer");
  return winner.stripeCustomerId;
}

billing.post("/checkout", validate("json", checkoutSchema), async (c) => {
  const user = c.get("user");
  if (!user) throw ApiError.unauthorized();
  const { priceId } = c.get("valid_json");
  const db = createDb(c.env.DB);
  const { stripe, allowedPriceIds, portalOrigin } = stripeDeps(c.env);
  await requireBillingEnabled(db);
  if (allowedPriceIds.length === 0) {
    throw ApiError.serviceUnavailable("Checkout prices are not configured");
  }
  if (!checkoutPriceAllowed(priceId, allowedPriceIds)) {
    throw ApiError.badRequest("Price is not allowed");
  }
  try {
    const customerId = await ensureCustomer(db, stripe, user);
    const url = await stripe.createCheckout({
      customerId,
      priceId,
      successUrl: `${portalOrigin}/billing?checkout=success`,
      cancelUrl: `${portalOrigin}/billing?checkout=canceled`,
    });
    return c.json({ url }, 200);
  } catch (err) {
    if (err instanceof StripeApiError) {
      logger.warn("stripe checkout failed", {
        requestId: c.get("requestId"),
        status: err.status,
      });
      throw ApiError.serviceUnavailable("Could not start checkout");
    }
    throw err;
  }
});

billing.post("/portal", async (c) => {
  const user = c.get("user");
  if (!user) throw ApiError.unauthorized();
  const db = createDb(c.env.DB);
  const { stripe, portalOrigin } = stripeDeps(c.env);
  await requireBillingEnabled(db);
  try {
    const customerId = await ensureCustomer(db, stripe, user);
    const url = await stripe.createPortalSession({
      customerId,
      returnUrl: `${portalOrigin}/billing`,
    });
    return c.json({ url }, 200);
  } catch (err) {
    if (err instanceof StripeApiError) {
      logger.warn("stripe portal failed", {
        requestId: c.get("requestId"),
        status: err.status,
      });
      throw ApiError.serviceUnavailable("Could not open billing portal");
    }
    throw err;
  }
});
