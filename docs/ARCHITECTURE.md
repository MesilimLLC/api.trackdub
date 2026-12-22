# Architecture — Authentication flow & request lifecycle

This document covers the portal API Worker (`src/index.ts`,
`cloudflare.config.ts` default mode) only. Desktop license activation is a separate Worker with
its own D1 and secrets — see `docs/ACTIVATION-CONTRACT.md` and
`src/activation/`.

## Topology

```
portal.trackdub.com                    api.trackdub.com (this Worker)
  React SPA, browser only                Hono + Better Auth + D1 + Drizzle
  fetch(..., credentials:"include") ───►  /api/auth/*   (Better Auth)
  no auth logic, no cookie reads          /api/health, /api/version
  route guards are UX only                /api/languages (public)
                                          /api/admin/invite (operator token)
                                          /api/dubs* (session) ───► AWS S3 + Batch
AWS EventBridge ───────────────────────►  /api/internal/batch-events (shared secret)
```

There is **no auth proxy**. The browser calls the Worker directly. The Worker is
the only authorization boundary — the portal's route guards are a UX nicety and
are never trusted.

## Session & cookie model

Sessions are cookie-based and **host-only** to `api.trackdub.com`:

- Cookie attributes: `Secure; HttpOnly; SameSite=Lax; Path=/`, **no `Domain`**.
- Host-only is achieved by (a) **omitting `baseURL`** so Better Auth derives the
  origin from request headers, and (b) leaving `crossSubDomainCookies`
  **disabled**. See `src/auth/index.ts`.
- The cookie is `HttpOnly`, so portal JavaScript can never read the session
  token. The portal only ever observes auth state via `GET /api/auth/session`.

Because the portal and API are on different subdomains, every portal request is
**cross-origin** and sent with `credentials: "include"`. That guarantees the
browser attaches both the session cookie and an `Origin` header — which Better
Auth requires for CSRF protection on state-changing requests (see
CONTRACT-MISMATCHES.md §CSRF).

## Request lifecycle

Every request flows through this chain (`src/index.ts`):

1. **request-id** — mint/propagate `x-request-id` (honors inbound `cf-ray`).
2. **logging** — structured JSON access log emitted after the handler with
   `requestId, method, path, status, durationMs`.
3. **CORS** — origin checked against the allowlist (`PORTAL_ORIGIN` + localhost).
   Credentials enabled; never `*`; `OPTIONS` preflight handled.
4. **routing**
   - `/api/auth/*` → Better Auth handler (plus a `/api/auth/session` alias).
   - `/api/health*`, `/api/version`, `/api/languages` → public, no session required.
   - `/api/admin/*` → `requireAdminToken` (operator bearer token).
   - `/api/dubs*` → `requireAuth` (session cookie). See [Cloud dubbing](#cloud-dubbing).
   - `/api/internal/batch-events` → shared secret in `x-trackdub-callback-secret`.
5. **error handling** — `app.onError` maps `ApiError` → its status/code, failed
   AWS requests → 503, config errors and anything unexpected → generic 500. Stack traces are logged, never
   returned. All errors share `{ error: { code, message, requestId } }`.

### Planned admin routes

The portal Worker does not mount `/api/users`, `/api/licenses`, or `/api/keys`.
`POST /api/admin/invite` still requires `ADMIN_API_TOKEN` via `requireAdminToken`.

The unmounted `cognitoAdmin` middleware is available for future admin handlers.
It requires a Cognito admin access token verified against the configured user
pool and app client (`COGNITO_ISSUER` and `COGNITO_CLIENT_ID`). It does not
accept Better Auth sessions. Any future session-based admin access must check
admin privileges separately; `requireAuth` only verifies identity.

## Authentication flows

### Sign in
`POST /api/auth/sign-in/email { email, password }` → Better Auth verifies the
credential account, creates a session row in D1, and returns the host-only
`Set-Cookie`. The portal stores nothing; the browser holds the cookie.

### Session check
`GET /api/auth/session` (aliased to Better Auth `get-session`) reads the cookie,
validates the session in D1, and returns `{ user, session } | null`. Portal
route guards call this (memoized) purely for UX.

### Sign out
`POST /api/auth/sign-out` invalidates the session row and clears the cookie.

### Forgot / reset password
`POST /api/auth/forget-password { email, redirectTo }` issues a reset token;
`POST /api/auth/reset-password { token, newPassword }` consumes it and (per
config) revokes existing sessions. PR1 has no email provider — the reset link is
logged (non-production only); email delivery is a later PR.

### Invite-only registration
Public sign-up is disabled (`disableSignUp: true`). Users are provisioned by an
operator via `POST /api/admin/invite` (guarded by `ADMIN_API_TOKEN`), which
creates the user + credential account through Better Auth's internal context
(`src/auth/provision.ts`) — mirroring exactly what the sign-up route does, but
bypassing the disabled public endpoint. Real invites then start the reset flow;
the bootstrap/seed path may set an initial password directly.

## Database

D1 (SQLite) accessed through Drizzle. Schema (`src/db/schema.ts`) includes the
Better Auth core set (`user`, `session`, `account`, `verification`) plus
`dub_jobs` for portal cloud jobs. Migrations are generated by Drizzle Kit into
`drizzle/` and applied with `cf d1 migrations apply ... --dir drizzle`. D1 has no interactive
transactions; Better Auth's D1 dialect uses `batch()` for atomicity. Billing and
API-key tables are still deferred.

## Cloud dubbing

`src/lib/dub-pipeline.ts` runs the jobs in `dub_jobs` on AWS Batch, and
`src/lib/aws.ts` is the client. The AWS side is `infra/production` in
`MesilimLLC/trackdub-cloud`. D1 says who owns a job and what the user sees; Batch says
what happened to it.

```
browser ── POST uploads, uploads/parts ────► Worker        (signs URLs only)
browser ── PUT parts ──────────────────────► S3 uploads/<user>/<uuid>/<file>
browser ── POST /api/dubs ─────────────────► Worker ── SubmitJob ──► Batch
                                                         worker ──► S3 tasks/<role>:<task>/
EventBridge ── "job X changed" ────────────► Worker ── DescribeJobs, complete.json ──► D1
cron, every 5 minutes ─────────────────────► Worker ── the same for every unfinished job
```

### Media

| Endpoint (`/api/dubs/…`) | |
| --- | --- |
| `POST uploads` | `{fileName, fileSize}` → `{filePath, uploadId, partSize, partCount}`. Up to 5 GB. |
| `POST uploads/parts` | `{filePath, uploadId, fileSize, partNumbers}` (up to 20) → `{parts: [{partNumber, size, url}]}`. The browser PUTs exactly that part of the file to each URL within 1 hour, and keeps the `ETag` of the response. |
| `POST uploads/complete` | `{filePath, uploadId, parts: [{partNumber, etag}]}` → the same as `upload`. Can be repeated. |
| `POST uploads/abort` | `{filePath, uploadId}` |
| `POST upload` | Up to 100 MB, through the Worker. |
| `GET :id/download` | The dub, or its subtitles with `?file=subtitles`, through the Worker. |
| `GET :id/download-url` | The same as `{url}`, directly from S3 and valid for 15 minutes. |

Unfinished uploads aren't stored in D1. The user's ID in the key makes an upload
theirs. The bucket deletes unfinished uploads and, after its retention period, all media.

### Submission

Batch can't detect a repeated submission, so the attempt is recorded first (`batch_state`):

| State | Meaning | Next |
| --- | --- | --- |
| `submit` | Not sent yet, or throttled. | Sent by the request, or else by the cron. |
| `submitting` | Sent, outcome not recorded. | After 2 minutes, the cron looks for the job by its name (`dub-<id>`). It is sent again only if Batch hasn't known it for 10 minutes. |
| `submitted` | `batch_job_id` is known. | Followed until it ends. |
| `settled` | Nothing left to do. | |
| null | From before the integration, never run. | None: migration 0002 marks the unfinished ones as failed. |

A unique index allows one active job per user, upload and language pair. Creating it
again returns the active one. If a second Batch job appears for the same row anyway,
it is stopped.

### State

Events only say which job changed. The state is always read from Batch, and a job that
has ended in D1 never changes again, so lost, repeated and reordered events make no
difference.

- **Completed** needs more than `SUCCEEDED`: `complete.json`, which the worker writes
  last, must be in the prefix of the job's last ECS task and name this job. A job can
  only write to the prefix of its own task, so it can't complete another one.
- **Progress** is read from `progress.json` when the user looks at a running job.
- **Cancelled** is recorded first. Then the Batch job is stopped, by the cron if that
  fails at first.
- `release_id` is the worker release that ran the job.

## Testing

Tests run in real `workerd` via `@cloudflare/vitest-plugin`, against an
isolated D1 with migrations applied at startup. Coverage: health/readiness,
version, CORS (allow/deny/preflight), error envelope + no-stack-leak, auth
middleware (401), authorization middleware (403), and the full session lifecycle
(sign-in → host-only cookie → protected access → session read → sign-out →
re-protected).
