import type { StripeEventLite } from "./billing";

/** Stripe's recommended replay tolerance (seconds). */
export const SIGNATURE_TOLERANCE_SEC = 300;

export type MappedEvent = {
  customerId: string;
  /** `plan` is empty when the event does not carry a price; the core falls back to the stored plan. */
  event: Omit<StripeEventLite, "plan"> & { plan?: string };
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const idOf = (v: unknown): string | undefined => str(v) ?? str(obj(v)?.id);

const SUBSCRIPTION_EVENTS = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
];

function mapSubscription(
  id: string,
  type: string,
  created: number,
  o: Obj,
): MappedEvent | undefined {
  const customerId = idOf(o.customer);
  const subscriptionId = str(o.id);
  const status = str(o.status);
  if (!customerId || !subscriptionId || !status) return undefined;
  const item = obj((Array.isArray(obj(o.items)?.data) ? (obj(o.items)!.data as unknown[]) : [])[0]);
  const plan = idOf(obj(item?.price)) ?? idOf(obj(o.plan));
  const periodEnd = num(o.current_period_end) ?? num(item?.current_period_end);
  return { customerId, event: { id, created, type, subscriptionId, status, plan, periodEnd } };
}

/**
 * Maps a verified Stripe event to the entitlement-relevant subset; undefined
 * means "not ours". Subscription events are the only authoritative source of
 * entitlement state — invoice events are ignored so an old invoice (paid or
 * failed) cannot restore or revoke entitlement.
 */
export function mapStripeEvent(raw: unknown): MappedEvent | undefined {
  const e = obj(raw);
  const id = str(e?.id);
  const type = str(e?.type);
  const created = num(e?.created);
  const object = obj(obj(e?.data)?.object);
  if (!e || !id || !type || created === undefined || !object) return undefined;
  if (SUBSCRIPTION_EVENTS.includes(type)) return mapSubscription(id, type, created, object);
  return undefined;
}
