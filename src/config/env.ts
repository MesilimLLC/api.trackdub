import { z } from "zod";
import type { Bindings } from "@/types/env";

/**
 * Startup configuration validation.
 *
 * Cloudflare Workers have no real "startup" hook, so we validate on first
 * request and cache the result. Invalid configuration fails fast with a clear
 * error instead of surfacing as a confusing downstream failure.
 *
 * Config is grouped deliberately:
 *   - secrets:  never logged, never sent to the client
 *   - public:   safe to expose (origins, environment name)
 *   - bindings: runtime objects (D1) — presence-checked, not parsed
 */

const secretsSchema = z.object({
  BETTER_AUTH_SECRET: z
    .string({ required_error: "BETTER_AUTH_SECRET is required" })
    .min(16, "BETTER_AUTH_SECRET must be at least 16 characters"),
  ADMIN_API_TOKEN: z
    .string({ required_error: "ADMIN_API_TOKEN is required" })
    .min(16, "ADMIN_API_TOKEN must be at least 16 characters"),
});

const publicSchema = z.object({
  APP_ENV: z.enum(["development", "staging", "production"]).default("production"),
  PORTAL_ORIGIN: z
    .string({ required_error: "PORTAL_ORIGIN is required" })
    .url("PORTAL_ORIGIN must be a valid URL"),
});

export interface CognitoConfig {
  issuer: string;
  clientId: string;
}

const dubSchema = z.object({
  AWS_REGION: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
  AWS_BATCH_JOB_QUEUE: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  AWS_BATCH_JOB_DEFINITION: z.string().regex(/^[A-Za-z0-9_-]{1,128}(:\d+)?$/),
  AWS_MEDIA_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  AWS_PROJECT_TAG: z.string().min(1),
  AWS_JOB_ROLE_ID: z.string().regex(/^AROA[A-Z0-9]{12,28}$/),
  DUB_PRESETS: z.string().regex(/^[a-z]{2,3}=[a-z0-9][a-z0-9-]*(,[a-z]{2,3}=[a-z0-9][a-z0-9-]*)*$/),
  AWS_ACCESS_KEY_ID: z.string().min(16),
  AWS_SECRET_ACCESS_KEY: z.string().min(16),
  // Also rejects the placeholder that OpenTofu sets in EventBridge until the real secret is set
  BATCH_CALLBACK_SECRET: z.string().min(32),
});

/** Where dubbing jobs run. */
export interface DubConfig {
  region: string;
  jobQueue: string;
  jobDefinition: string;
  mediaBucket: string;
  projectTag: string;
  /** Unique ID of the jobs' IAM role. With the ECS task ID, it names the prefix that a job can write to. */
  jobRoleId: string;
  /** Model preset by target language. */
  presets: ReadonlyMap<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  callbackSecret: string;
}

export interface AppConfig {
  secrets: z.infer<typeof secretsSchema>;
  public: z.infer<typeof publicSchema>;
  /** Present only when Cognito Bearer auth is configured. */
  cognito: CognitoConfig | null;
  /** Origins allowed by CORS: the portal plus local dev. */
  allowedOrigins: string[];
}

const LOCAL_DEV_ORIGINS = ["http://localhost:8080", "http://localhost:5173", "http://localhost:3000"];

let cached: AppConfig | null = null;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Optional Cognito Bearer auth settings. Both vars set (non-empty) enables it,
 * both unset or empty disables it, exactly one set is a configuration error.
 */
export function loadCognitoConfig(
  env: Pick<Bindings, "COGNITO_ISSUER" | "COGNITO_CLIENT_ID">,
): CognitoConfig | null {
  const issuer = (env.COGNITO_ISSUER ?? "").trim().replace(/\/+$/, "");
  const clientId = (env.COGNITO_CLIENT_ID ?? "").trim();
  if (!issuer && !clientId) return null;
  if (!issuer || !clientId) {
    throw new ConfigError("COGNITO_ISSUER and COGNITO_CLIENT_ID must be set together");
  }
  if (!z.string().url().safeParse(issuer).success || !issuer.startsWith("https://")) {
    throw new ConfigError("COGNITO_ISSUER must be an https URL");
  }
  return { issuer, clientId };
}

/**
 * Cloud dubbing settings, or null while they are incomplete. They don't depend on `DUB_PROCESSOR_ENABLED`: with it
 * turned off, no new jobs are accepted, but the existing ones are still followed to their end.
 */
export function loadDubConfig(env: Bindings): DubConfig | null {
  const parsed = dubSchema.safeParse(env);
  if (!parsed.success) return null;
  const settings = parsed.data;
  return {
    region: settings.AWS_REGION,
    jobQueue: settings.AWS_BATCH_JOB_QUEUE,
    jobDefinition: settings.AWS_BATCH_JOB_DEFINITION,
    mediaBucket: settings.AWS_MEDIA_BUCKET,
    projectTag: settings.AWS_PROJECT_TAG,
    jobRoleId: settings.AWS_JOB_ROLE_ID,
    presets: new Map(settings.DUB_PRESETS.split(",").map((entry) => entry.split("=") as [string, string])),
    accessKeyId: settings.AWS_ACCESS_KEY_ID,
    secretAccessKey: settings.AWS_SECRET_ACCESS_KEY,
    callbackSecret: settings.BATCH_CALLBACK_SECRET,
  };
}

/**
 * Validate and return the app configuration. Throws {@link ConfigError} with an
 * aggregated, secret-free message when anything is missing or malformed.
 */
export function loadConfig(env: Bindings): AppConfig {
  if (cached) return cached;

  const issues: string[] = [];

  // Bindings are runtime objects — presence check only.
  if (!env.DB) issues.push("D1 binding `DB` is not bound");

  const secrets = secretsSchema.safeParse(env);
  if (!secrets.success) {
    for (const issue of secrets.error.issues) issues.push(issue.message);
  }

  const publicCfg = publicSchema.safeParse(env);
  if (!publicCfg.success) {
    for (const issue of publicCfg.error.issues) issues.push(issue.message);
  }

  let cognito: CognitoConfig | null = null;
  try {
    cognito = loadCognitoConfig(env);
  } catch (err) {
    issues.push(err instanceof Error ? err.message : "Invalid Cognito configuration");
  }

  if (env.DUB_PROCESSOR_ENABLED === "true") {
    for (const issue of dubSchema.safeParse(env).error?.issues ?? []) {
      issues.push(`DUB_PROCESSOR_ENABLED needs a valid ${issue.path.join(".")}`);
    }
  }

  if (issues.length > 0 || !secrets.success || !publicCfg.success) {
    throw new ConfigError(`Invalid Worker configuration:\n- ${issues.join("\n- ")}`);
  }

  cached = {
    secrets: secrets.data,
    public: publicCfg.data,
    cognito,
    allowedOrigins: [publicCfg.data.PORTAL_ORIGIN, ...LOCAL_DEV_ORIGINS],
  };
  return cached;
}

/** Test helper — clears the memoized config between cases. */
export function __resetConfigCache(): void {
  cached = null;
}
