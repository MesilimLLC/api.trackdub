# trackdub-api

**api.trackdub.com** — Cloudflare Worker backend for the Trackdub portal.
Better Auth + D1 + Drizzle + Hono. This repo owns authentication, authorization,
and API routing. The portal (`portal.trackdub.com`) is a browser-only SPA that
talks to this Worker with `credentials: "include"`; no backend logic lives in
the portal.

> **Scope:** Auth, health, version, languages, admin invite, and **cloud dubbing**
> (`/api/dubs*`: uploads, jobs on AWS Batch, downloads), which is disabled until
> its AWS environment is deployed and verified. Billing, keys, and webhooks are
> still later work.

## Stack

- **Cloudflare Workers** (`src/index.ts`, Hono app)
- **Better Auth** — email/password, invite-only, host-only session cookies
- **Cloudflare D1** (SQLite) via **Drizzle ORM** + Drizzle Kit migrations
- **AWS S3 + Batch** (called with `aws4fetch`) — media and GPU jobs of cloud dubbing
- **Zod** for config + request validation
- **Vitest** (`@cloudflare/vitest-plugin`) — tests run in real `workerd`

## Layout

```
src/
  index.ts          Worker entry: middleware chain + route mounting
  config/env.ts     Fail-fast config validation (secrets / public / bindings)
  auth/             Better Auth factory + invite provisioning
  db/               Drizzle client + Better Auth schema
  middleware/       request-id, logging, error, auth, authorize, validate
  routes/           health, version, languages, admin (invite), dubs, batch-events
  lib/              logger, errors, crypto, static languages, AWS client, dub pipeline
  types/            Bindings + Hono Variables
drizzle/            Generated SQL migrations (applied via `cf d1 migrations apply <DB_ID> --dir drizzle`)
test/               health, cors, error, auth-middleware, session
docs/               ARCHITECTURE.md, CONTRACT-MISMATCHES.md
```

## Environment variables

| Name                  | Kind    | Where set                                   | Notes |
| --------------------- | ------- | ------------------------------------------- | ----- |
| `APP_ENV`             | public  | `cloudflare.config.ts` (`portalWorker.env`)          | `development` \| `staging` \| `production` |
| `PORTAL_ORIGIN`       | public  | `cloudflare.config.ts` (`portalWorker.env`)          | Exact portal origin, e.g. `https://portal.trackdub.com`. Drives CORS + trustedOrigins. |
| `BETTER_AUTH_SECRET`  | secret  | `.dev.vars` (local) / `cf workers secrets update`    | ≥16 chars. `openssl rand -base64 32`. Signs sessions. |
| `ADMIN_API_TOKEN`     | secret  | `.dev.vars` (local) / `cf workers secrets update`    | ≥16 chars. Guards the invite endpoint. |
| `STRIPE_SECRET_KEY` | secret (optional) | `.dev.vars` / `cf workers secrets update` | Stripe API key for `/api/billing/*` and the webhook, which reads the subscription from Stripe. Both return 503 when unset. |
| `STRIPE_WEBHOOK_SECRET` | secret (optional) | `.dev.vars` / `cf workers secrets update` | Stripe webhook signing secret for `/api/webhooks/stripe`. |
| `STRIPE_ALLOWED_PRICE_IDS` | public (optional) | `cloudflare.config.ts` (`portalWorker.env`) | Comma-separated price IDs allowed for checkout. |
| `COGNITO_ISSUER` | public (optional) | `cloudflare.config.ts` (`portalWorker.env`) | Cognito user pool issuer, `https://cognito-idp.<region>.amazonaws.com/<poolId>`. Set together with `COGNITO_CLIENT_ID` at cutover; omit both until then. Exactly one set fails config validation. |
| `COGNITO_CLIENT_ID` | public (optional) | `cloudflare.config.ts` (`portalWorker.env`) | App client ID the Cognito access tokens must be issued to. |
| `DB`                  | binding | `cloudflare.config.ts` (`bindings.d1`)               | D1 database. |
| `DUB_PROCESSOR_ENABLED`, `AWS_*`, `DUB_PRESETS`, `BATCH_CALLBACK_SECRET` | public / secret (optional) | see [Cloud dubbing](#cloud-dubbing) | Unset until the AWS environment is verified. |

Config is validated on first request (`src/config/env.ts`); anything missing or
malformed fails fast with a clear, secret-free error.

Copy `.dev.vars.example` → `.dev.vars` for local development.

## Develop

```bash
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars   # then fill in secrets
bun run db:generate              # regenerate migrations after schema changes
bun run db:migrate:local         # apply migrations to local D1
bun run dev                      # cf dev
bun test                         # vitest (workerd)
bun run typecheck                # tsc --noEmit
```

## Deploy

1. **Create the D1 database** and paste its id into `cloudflare.config.ts`
   (`portalWorker.env.DB`):

   ```bash
   npx cf d1 create trackdub_api
   ```

2. **Set secrets** for the deployed Worker:

   ```bash
   npx cf workers secrets update BETTER_AUTH_SECRET --worker trackdub-api --type secret_text
   npx cf workers secrets update ADMIN_API_TOKEN --worker trackdub-api --type secret_text
   ```

3. **Apply migrations** to the remote D1:

   ```bash
   bun run db:migrate:remote
   ```

4. **Deploy** and attach the custom domain (`api.trackdub.com` is configured in
   `portalWorker.domains` in `cloudflare.config.ts`):

   ```bash
   bun run deploy
   ```

5. **Verify:**

    ```bash
    curl https://api.trackdub.com/api/health      # 200 { status: "healthy", ... }, or 503 { status: "degraded", ... } when D1 is down
    curl https://api.trackdub.com/api/health/ready # 200 { status: "ready" }, or 503 { status: "unavailable", ... } when D1 is down
    curl https://api.trackdub.com/api/version     # 200, build metadata from the CF_VERSION_METADATA binding ("unknown" locally)
    ```

## Cloud dubbing

Jobs run on AWS Batch, in the environment that `infra/production` in
`MesilimLLC/trackdub-cloud` creates. How this Worker works with it is described in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#cloud-dubbing).

| Name | Kind | Value |
| ---- | ---- | ----- |
| `AWS_REGION`, `AWS_BATCH_JOB_QUEUE`, `AWS_BATCH_JOB_DEFINITION`, `AWS_MEDIA_BUCKET`, `AWS_PROJECT_TAG`, `AWS_JOB_ROLE_ID` | public | `tofu output api_config` in `infra/production` |
| `DUB_PRESETS` | public | Model preset for each target language, e.g. `es=poc-server-es-qwen-v1,zh=poc-server-zh-v1`. Jobs for other target languages are rejected. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | secret | Access key of the IAM user named in `api_config`. It can only use this queue and its media. |
| `BATCH_CALLBACK_SECRET` | secret | ≥32 chars, `openssl rand -hex 32`. The same value goes into the EventBridge connection. |
| `DUB_PROCESSOR_ENABLED` | public | `true` accepts uploads and jobs. |

Without all the other settings, cloud dubbing does nothing. With them, this Worker
follows existing jobs, even if `DUB_PROCESSOR_ENABLED` is unset. Setting it to `true`
while another setting is missing or invalid fails config validation, and so every
request: set it last.

To enable cloud dubbing, once the AWS environment is deployed:

1. Apply the migrations and deploy this Worker.
2. Set the secrets with `cf workers secrets update`, and the public values in
   `cloudflare.config.ts`. Deploy.
3. Point the EventBridge callback to `https://api.trackdub.com/api/internal/batch-events`.
4. Verify the environment with real jobs (see `infra/production/README.md`).
5. Set `DUB_PROCESSOR_ENABLED`. There is no limit per user yet: add one before
   opening it to users who aren't trusted.

To stop taking jobs, unset `DUB_PROCESSOR_ENABLED`. Running jobs are finished.

## Bootstrap the first user

Registration is invite-only, so seed the first operator with the admin token.
Because PR1 ships no email provider, pass an initial `password` to seed directly
(subsequent real invites omit `password` and use the reset flow):

```bash
curl -X POST https://api.trackdub.com/api/admin/invite \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"you@trackdub.com","name":"You","password":"a-strong-initial-password"}'
```

Then sign in from the portal. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
for the auth flow and [docs/CONTRACT-MISMATCHES.md](docs/CONTRACT-MISMATCHES.md)
for differences discovered against the portal contract.
