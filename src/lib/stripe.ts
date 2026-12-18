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

let fetchOverride: FetchLike | undefined;

/** Test seam: override outbound Stripe requests without touching global fetch. */
export function __setStripeFetchForTests(fetchImpl?: FetchLike): void {
  fetchOverride = fetchImpl;
}

export class StripeClient {
  constructor(
    private readonly secretKey: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async post(
    path: string,
    params: Record<string, string>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const doFetch = this.fetchImpl ?? fetchOverride ?? fetch;
    const res = await doFetch(`https://api.stripe.com${path}`, {
      method: "POST",
      headers,
      body: new URLSearchParams(params).toString(),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new StripeApiError(`stripe_http_${res.status}`, res.status, detail.slice(0, 200));
    }
    return (await res.json()) as Record<string, unknown>;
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
