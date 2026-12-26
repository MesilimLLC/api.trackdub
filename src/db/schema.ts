import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Better Auth core schema (Drizzle / SQLite for D1) plus application tables.
 *
 * Auth column names follow Better Auth so the Drizzle adapter maps cleanly.
 * Timestamps are integer epoch-millis (`{ mode: "timestamp_ms" }`).
 */

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
  refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * - `submit`: to be submitted to Batch
 * - `submitting`: a request was sent, and its outcome isn't recorded: the job may exist in Batch
 * - `submitted`: `batchJobId` is known, and Batch has to be asked for its state
 * - `settled`: nothing left to do
 */
export type BatchState = "submit" | "submitting" | "submitted" | "settled";

/**
 * Portal cloud dub jobs. Status strings match portal `JobStatus`.
 * AWS Batch runs them (src/lib/dub-pipeline.ts). Do not fake completion.
 */
export const dubJobs = sqliteTable(
  "dub_jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectName: text("project_name").notNull(),
    sourceLanguage: text("source_language").notNull(),
    targetLanguage: text("target_language").notNull(),
    status: text("status").notNull().default("Queued"),
    inputMediaPath: text("input_media_path").notNull(),
    outputMediaPath: text("output_media_path"),
    progressPercent: integer("progress_percent").notNull().default(0),
    currentStage: text("current_stage"),
    errorMessage: text("error_message"),
    durationSeconds: integer("duration_seconds"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    /** Where the job is on its way through Batch. Null: from before the integration, never submitted. */
    batchState: text("batch_state").$type<BatchState>(),
    batchStateAt: integer("batch_state_at", { mode: "timestamp_ms" }),
    batchJobId: text("batch_job_id"),
    /** ECS task of the latest attempt. It names the prefix with the attempt's results. */
    batchTaskId: text("batch_task_id"),
    /** Worker release (trackdub-cloud) that ran the latest attempt. */
    releaseId: text("release_id"),
    subtitlesPath: text("subtitles_path"),
  },
  (table) => [
    index("dub_jobs_user_id_idx").on(table.userId),
    index("dub_jobs_user_status_idx").on(table.userId, table.status),
    index("dub_jobs_user_created_idx").on(table.userId, table.createdAt),
    index("dub_jobs_batch_state_idx").on(table.batchState),
    uniqueIndex("dub_jobs_batch_job_id_idx").on(table.batchJobId),
    // Creating the same job again while it is active returns the existing one. An upload has a path of its own.
    uniqueIndex("dub_jobs_active_idx")
      .on(table.userId, table.inputMediaPath, table.sourceLanguage, table.targetLanguage)
      .where(sql`${table.batchState} is not null and ${table.status} in ('Queued', 'Running')`),
  ],
);

/** Singleton app configuration (id = "global"). Absent row = quotas disabled. */
export const appConfig = sqliteTable("app_config", {
  id: text("id").primaryKey(),
  signupMode: text("signup_mode").notNull().default("invite_only"),
  billingEnabled: integer("billing_enabled", { mode: "boolean" }).notNull().default(false),
  maxActive: integer("max_active").notNull().default(5),
  maxPerDay: integer("max_per_day").notNull().default(20),
  queuedMaxMs: integer("queued_max_ms").notNull().default(30 * 60 * 1000),
  runningMaxMs: integer("running_max_ms").notNull().default(2 * 60 * 60 * 1000),
  changedBy: text("changed_by").notNull().default("seed"),
  changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
});

/** Invite-only signup invitations (ported from the portal Amplify backend). */
export const invitations = sqliteTable(
  "invitations",
  {
    id: text("id").primaryKey(),
    emailNormalized: text("email_normalized").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("invitations_email_idx").on(table.emailNormalized)],
);

/** Billing entitlement per user (one row per user; folded from Stripe events). */
export const entitlements = sqliteTable("entitlements", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  plan: text("plan").notNull().default(""),
  allowsJobs: integer("allows_jobs", { mode: "boolean" }).notNull().default(false),
  periodEnd: integer("period_end", { mode: "timestamp_ms" }),
  lastEventCreated: integer("last_event_created").notNull().default(0),
  lastEventId: text("last_event_id").notNull().default(""),
  subscriptionId: text("subscription_id").notNull().default(""),
  status: text("status").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** One row per Stripe subscription; `entitlements` is derived from a user's rows. */
export const subscriptionStates = sqliteTable(
  "subscription_states",
  {
    subscriptionId: text("subscription_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    plan: text("plan").notNull(),
    allowsJobs: integer("allows_jobs", { mode: "boolean" }).notNull(),
    periodEnd: integer("period_end", { mode: "timestamp_ms" }),
    lastEventCreated: integer("last_event_created").notNull(),
    lastEventId: text("last_event_id").notNull(),
    status: text("status").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("subscription_states_user_idx").on(table.userId)],
);

/** Stripe webhook idempotency: claimed -> done (lease-reclaimable while claimed). */
export const stripeEvents = sqliteTable("stripe_events", {
  id: text("id").primaryKey(),
  processedAt: integer("processed_at", { mode: "timestamp_ms" }).notNull(),
  status: text("status").notNull().default("claimed"),
});

/** Terminal job usage accounting (one row per job id). */
export const usageRecords = sqliteTable("usage_records", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  target: text("target").notNull(),
  inputSeconds: integer("input_seconds"),
  finalStatus: text("final_status").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** Idempotent job creation: id = hash(userId + NUL + idempotency key). */
export const idempotency = sqliteTable(
  "idempotency",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    jobId: text("job_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("idempotency_user_idx").on(table.userId)],
);

/** Maps a user to their Stripe customer (one per user; customer id unique). */
export const billingCustomers = sqliteTable(
  "billing_customers",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("billing_customers_stripe_idx").on(table.stripeCustomerId)],
);

export const schema = {
  user,
  session,
  account,
  verification,
  dubJobs,
  appConfig,
  invitations,
  entitlements,
  subscriptionStates,
  stripeEvents,
  usageRecords,
  idempotency,
  billingCustomers,
};
