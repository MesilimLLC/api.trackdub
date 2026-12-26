/** Minimal Stripe REST adapter over fetch (no SDK dependency in Workers). */

export class StripeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "StripeApiError";
  }
}

export interface StripeCheckoutInput {
  customerId: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
}

export interface StripePortalInput {
  customerId: string;
  returnUrl: string;
}

type FetchLike = typeof fetch;

export class StripeClient {
  constructor(
    private readonly secretKey: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.secretKey}`);
    const doFetch = this.fetchImpl ?? fetch;
    const res = await doFetch(`https://api.stripe.com${path}`, { ...init, headers });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new StripeApiError(`stripe_http_${res.status}`, res.status, detail.slice(0, 200));
    }
    return (await res.json()) as Record<string, unknown>;
  }

  private post(path: string, params: Record<string, string>, idempotencyKey?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    return this.request(path, { method: "POST", headers, body: new URLSearchParams(params).toString() });
  }

  /** The subscription as Stripe has it now, canceled ones included. */
  getSubscription(id: string): Promise<Record<string, unknown>> {
    return this.request(`/v1/subscriptions/${encodeURIComponent(id)}`, { method: "GET" });
  }

  /** Creates the user's Stripe customer at most once (idempotency keyed on sub). */
  async ensureCustomer(sub: string, email: string): Promise<string> {
    const data = await this.post(
      "/v1/customers",
      { email, "metadata[sub]": sub },
      `customer-${sub}`,
    );
    if (typeof data.id !== "string" || !data.id) {
      throw new StripeApiError("stripe_no_customer_id", 502);
    }
    return data.id;
  }

  async createCheckout(input: StripeCheckoutInput): Promise<string> {
    const data = await this.post("/v1/checkout/sessions", {
      mode: "subscription",
      customer: input.customerId,
      "line_items[0][price]": input.priceId,
      "line_items[0][quantity]": "1",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    });
    if (typeof data.url !== "string" || !data.url) {
      throw new StripeApiError("stripe_no_url", 502);
    }
    return data.url;
  }

  async createPortalSession(input: StripePortalInput): Promise<string> {
    const data = await this.post("/v1/billing_portal/sessions", {
      customer: input.customerId,
      return_url: input.returnUrl,
    });
    if (typeof data.url !== "string" || !data.url) {
      throw new StripeApiError("stripe_no_url", 502);
    }
    return data.url;
  }
}
