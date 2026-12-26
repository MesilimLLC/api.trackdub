import type { CognitoClaims } from "@/lib/cognito";
import type { Session, User } from "better-auth/types";

/**
 * Cloudflare bindings + injected vars available on `env`.
 * Kept in one place so `cloudflare.config.ts` and code stay in sync.
 */
export interface Bindings {
  // --- D1 binding ---
  DB: D1Database;

  // --- Public configuration (`cloudflare.config.ts` bindings.text) ---
  APP_ENV: string;
  PORTAL_ORIGIN: string;
  /** Set to "true" to accept uploads and jobs. Needs every setting under "Cloud dubbing". */
  DUB_PROCESSOR_ENABLED?: string;

  // --- Cloud dubbing (see README.md; `tofu output api_config` in trackdub-cloud's infra/production) ---
  AWS_REGION?: string;
  AWS_BATCH_JOB_QUEUE?: string;
  AWS_BATCH_JOB_DEFINITION?: string;
  AWS_MEDIA_BUCKET?: string;
  AWS_PROJECT_TAG?: string;
  AWS_JOB_ROLE_ID?: string;
  /** Model preset for each target language, e.g. "es=preset-a,zh=preset-b". */
  DUB_PRESETS?: string;
  /** Secret. */
  AWS_ACCESS_KEY_ID?: string;
  /** Secret. */
  AWS_SECRET_ACCESS_KEY?: string;
  /** Secret that EventBridge sends with job state changes. */
  BATCH_CALLBACK_SECRET?: string;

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
