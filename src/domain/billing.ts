import { createHmac, timingSafeEqual } from 'node:crypto';

export type StripeEventLite = {
  id: string;
  /** Stripe `created`, Unix seconds. */
  created: number;
  type: string;
  subscriptionId: string;
  status: string;
  plan: string;
  /** Current period end, Unix seconds. */
  periodEnd?: number;
};

export type Entitlement = {
  plan: string;
  allowsJobs: boolean;
  periodEnd?: number;
  lastEventCreated: number;
  /** Id of the event that produced this state; breaks ties between equal `created` values. */
  lastEventId: string;
  subscriptionId: string;
  status: string;
};

const ENTITLED_STATUSES: readonly string[] = ['active', 'trialing'];

/**
 * Stripe scheme: header `t=<unix>,v1=<hex>[,v1=<hex>...]`, signature is
 * HMAC-SHA256(secret, `${t}.${payload}`). `now` is Unix seconds.
 * Accepts when any v1 matches and |now - t| <= toleranceSec.
 */
export function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  now: number,
  toleranceSec: number,
): boolean {
  if (!header || !secret) return false;
  let t: string | undefined;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t ??= v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t) || sigs.length === 0) return false;
  const ts = Number(t);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > toleranceSec) return false;

  const expected = createHmac('sha256', secret).update(`${t}.${payload}`).digest();
  let ok = false;
  for (const sig of sigs) {
    if (!/^[0-9a-fA-F]{64}$/.test(sig)) continue;
    const given = Buffer.from(sig, 'hex');
    if (given.length === expected.length && timingSafeEqual(given, expected)) ok = true;
  }
  return ok;
}

function isNewer(ev: StripeEventLite, prev: Entitlement): boolean {
  if (ev.created !== prev.lastEventCreated) return ev.created > prev.lastEventCreated;
  return ev.id > prev.lastEventId;
}

/**
 * Entitlement follows the latest event by (`created`, then `id`). Older events and
 * the same event replayed leave `prev` unchanged, so folding is order-insensitive.
 */
export function reduceEntitlement(
  prev: Entitlement | undefined,
  ev: StripeEventLite,
): Entitlement {
  if (prev && !isNewer(ev, prev)) return prev;
  const deleted = ev.type === 'customer.subscription.deleted';
  return {
    plan: ev.plan,
    allowsJobs: !deleted && ENTITLED_STATUSES.includes(ev.status),
    periodEnd: ev.periodEnd,
    lastEventCreated: ev.created,
    lastEventId: ev.id,
    subscriptionId: ev.subscriptionId,
    status: ev.status,
  };
}

/** Folds events, applying each event id once, in any order. */
export function foldEvents(
  events: readonly StripeEventLite[],
  initial?: Entitlement,
): Entitlement | undefined {
  const seen = new Set<string>();
  let state = initial;
  for (const ev of events) {
    if (seen.has(ev.id)) continue;
    seen.add(ev.id);
    state = reduceEntitlement(state, ev);
  }
  return state;
}

export function checkoutPriceAllowed(priceId: string, allowed: readonly string[]): boolean {
  return priceId.length > 0 && allowed.includes(priceId);
}
