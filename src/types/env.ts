import type { CognitoClaims } from "@/lib/cognito";
import type { Session, User } from "better-auth/types";

/**
 * Cloudflare bindings + injected vars available on `env`.
 * Kept in one place so `cloudflare.config.ts` and code stay in sync.
 */
export interface Bindings {
  // --- D1 / R2 bindings ---
  DB: D1Database;
  MEDIA: R2Bucket;

  // --- Public configuration (`cloudflare.config.ts` bindings.text) ---
  APP_ENV: string;
  PORTAL_ORIGIN: string;
  /** Set to "true" only while a real dub queue consumer is deployed. */
  DUB_PROCESSOR_ENABLED?: string;

  /** Cognito user pool issuer, e.g. https://cognito-idp.<region>.amazonaws.com/<poolId>. */
  COGNITO_ISSUER?: string;
  /** Cognito app client ID the access tokens must be issued to. */
  COGNITO_CLIENT_ID?: string;

  // --- Secrets (.dev.vars locally, `cf workers secrets update` deployed) ---
  BETTER_AUTH_SECRET: string;
  ADMIN_API_TOKEN: string;
  /** Optional — when absent, password-reset emails are logged but not sent. */
  RESEND_API_KEY?: string;
  /** Optional billing (Stripe) configuration; routes report unavailable when absent. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Comma-separated Stripe price IDs allowed for checkout. */
  STRIPE_ALLOWED_PRICE_IDS?: string;

  // --- Injected at build/deploy time (optional) ---
  CF_VERSION_METADATA?: { id: string; tag?: string };
}

/**
 * Per-request values set by middleware and read downstream (Hono `c.var`).
 */
export interface Variables {
  requestId: string;
  session: Session | null;
  user: User | null;
  /** Set when an admin request was authenticated with a Cognito access token. */
  cognitoAdmin?: CognitoClaims;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};
