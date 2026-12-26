import { Hono } from "hono";
import { cors } from "hono/cors";
import { createAuth } from "@/auth";
import { loadConfig } from "@/config/env";
import { requestId } from "@/middleware/request-id";
import { requestLogging } from "@/middleware/logging";
import { onError } from "@/middleware/error";
import { ApiError, toErrorBody } from "@/lib/errors";
import { health } from "@/routes/health";
import { version } from "@/routes/version";
import { languages } from "@/routes/languages";
import { admin } from "@/routes/admin";
import { billing } from "@/routes/billing";
import { dubs } from "@/routes/dubs";
import { webhooks } from "@/routes/webhooks";
import { batchEvents } from "@/routes/batch-events";
import { DubPipeline } from "@/lib/dub-pipeline";
import type { AppEnv, Bindings } from "@/types/env";

const app = new Hono<AppEnv>();

// --- Cross-cutting middleware (order matters) ---
app.use("*", requestId);
app.use("*", requestLogging);

// CORS: only the portal origin + local dev, credentials enabled, never `*`.
// Origin is validated against the configured allowlist per request.
app.use("*", async (c, next) => {
  const { allowedOrigins } = loadConfig(c.env);
  return cors({
    origin: (origin) => (origin && allowedOrigins.includes(origin) ? origin : null),
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    exposeHeaders: ["Content-Disposition"], // file name of a download
    maxAge: 86400,
  })(c, next);
});

// Contract alias: the portal calls `GET /api/auth/session`, but Better Auth
// serves this at `/api/auth/get-session`. Rather than change the frontend, we
// rewrite the path onto Better Auth's handler so response + cookie behavior are
// identical. See docs/CONTRACT-MISMATCHES.md.
app.get("/api/auth/session", (c) => {
  const auth = createAuth(c.env);
  const url = new URL(c.req.url);
  url.pathname = "/api/auth/get-session";
  return auth.handler(new Request(url, c.req.raw));
});

// --- Better Auth: owns everything else under /api/auth/* ---
// (sign-in/email, sign-out, get-session, forget-password, reset-password, ...)
app.on(["GET", "POST"], "/api/auth/*", (c) => {
  const auth = createAuth(c.env);
  return auth.handler(c.req.raw);
});

// --- Application routes ---
app.route("/api/health", health);
app.route("/api/version", version);
app.route("/api/languages", languages);
app.route("/api/admin", admin);
app.route("/api/billing", billing);
app.route("/api/webhooks", webhooks);
// Portal CreateJobPage posts to `/api/dubs/` (trailing slash). Keep the root
// app strict (default) so health/auth/admin do not silently accept trailing
// slashes; mount dubs at both paths and keep the dubs sub-app `strict: false`.
app.route("/api/dubs", dubs);
app.route("/api/dubs/", dubs);
// Called by EventBridge, not by the portal
app.route("/api/internal/batch-events", batchEvents);

// --- 404 + centralized error handling ---
app.notFound((c) =>
  c.json(toErrorBody(ApiError.notFound(), c.get("requestId") ?? "unknown"), 404),
);
app.onError(onError);

/** Cron trigger (cloudflare.config.ts): catches up on job events that were missed. */
async function scheduled(_controller: ScheduledController, env: Bindings): Promise<void> {
  await DubPipeline.from(env)?.reconcile();
}

export default Object.assign(app, { scheduled });
