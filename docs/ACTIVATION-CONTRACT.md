# Activation service contract

`src/activation/` is a **separate Cloudflare Worker** (`trackdub-activation`,
deployed from `cloudflare.config.ts` with `--mode activation`) from the portal API in this repo.
It handles desktop license activation for `Trackdub-gated`, and exists
because that repo's release gate — `verify-release` — refuses to package a
build while
`src/Trackdub.App.Avalonia/Licensing/production/trackdub.trust.json` still
carries `REPLACE_BEFORE_PRODUCTION_RELEASE` placeholders for `Issuer`,
`Audience`, and `ActivationEndpoint`.

It is deployed as its own Worker, with its own D1 database and its own
`SIGNING_KEY` secret, so that a bug anywhere in the portal Worker's routes can
never reach the key that signs license tokens.

## Why it looks like this: ported from a service that was never deployed

The implementation here is adapted from
`MesilimLLC/Trackdub-Monorepo-Archive`'s `services/activation-service/` — a
complete, previously-reviewed Cloudflare Worker that was **never deployed**
(no matching Worker or D1 database existed in the account before this PR).
The SQL for seat accounting (`src/activation/lib/seats.ts`) is ported
verbatim from that source, including its concurrency handling: every
INSERT/UPDATE that claims a seat carries its `COUNT(*) < max_machines`
predicate in the same statement as the write, so two requests racing for the
last seat cannot both succeed.

**One thing was not safe to port verbatim.** The reference implementation's
token claims never included `kid`. The desktop's
`DesktopLicenseSignatureTrustStore.ResolvePublicKeyPem` returns `null`
immediately for a null/empty key id, which means a Release build would fail
to verify signature on every token that service would have issued. Every
token minted here carries `kid` (and `iss`/`aud`) — see
`src/activation/lib/jwt.ts` for the full explanation, including a
JWT-convention subtlety: the desktop's `LicenseTokenParser` reads `kid` from
the **JWT payload**, not the header, so it's emitted in both places.

## Wire contract (desktop-facing)

Verified against `Trackdub-gated/src/Trackdub.App.Avalonia/ViewModels/LicensePanelViewModel.cs`,
which is a finished HTTP client, not a stub — this is not a proposed
contract, it's what already ships:

| Endpoint | Called by shipped desktop? | Request | Success | Errors |
|---|---|---|---|---|
| `POST /activate` | Yes | `{key, fingerprint}` | 200 `{token}` | `invalid_key` 400, `invalid_fingerprint` 400, `key_revoked` 403, `max_activations` 409 `{max}` |
| `POST /deactivate` | Yes | `{key, fingerprint}` | 200 `{status:"released"}` (idempotent) | same as above |
| `POST /reactivate` | No (support/future use) | `{key, old_fingerprint, new_fingerprint}` | 200 `{token}` | above + `activation_not_found` 400/409, `max_activations` **403** (not 409 — an inconsistency inherited from the reference implementation, not introduced here) |
| `POST /status` | No (support/future use) | `{key}` | 200 `{tier, status, activations_used, activations_max, expires_at, dev_unlimited?}` | `invalid_key` 400, `key_revoked` 403 |
| `POST /admin/licenses` | No (operator-only, `Authorization: Bearer <ADMIN_API_TOKEN>`) | `{email, tier?, maxMachines?}` | 201 `{licenseKey, licenseId}` | portal-style `{error:{code,message,requestId}}` |
| `PUT /admin/licenses/:id/features/:feature` | No (operator-only, bearer admin token) | optional `{note}` | 200 `{licenseId, feature, enabled:true}` (idempotent) | 400 unknown feature, 404 unknown license, 403 bad token |
| `DELETE /admin/licenses/:id/features/:feature` | No (operator-only) | none | 200 `{licenseId, feature, enabled:false}` | same as above |
| `POST /nvidia/authorize` | Planned (gated desktop) | `{key, fingerprint, artifact_id}` | 200 `{artifact_id, expires_at, parts:[{index, blob, url}]}` | see "NVIDIA restricted acquisition" |

`fingerprint` is a 64-char lowercase hex SHA-256, produced by
`Trackdub/src/Trackdub.Licensing/HardwareFingerprintProvider.cs`.

## NVIDIA restricted acquisition

`POST /nvidia/authorize` only signs artifacts in the server-side catalog. The
request must use an active paid license, an already active device, and the
required feature grants. Authorization never creates or consumes an activation.
Catalog entries remain unavailable until their status and redistribution
permissions are explicitly approved.

The endpoint returns a flat `{error: string}` response on failure:

- `invalid_key` or `invalid_fingerprint` or `invalid_artifact`: 400.
- `key_revoked`, `license_not_paid`, `device_not_activated`,
  `feature_not_enabled`, `artifact_disabled`, or `artifact_restricted`: 403.
- `artifact_not_found`: 404.
- `signing_unavailable`: 503 with `Retry-After: 30` (seconds). Retry after the
  indicated delay; signing can be unavailable while Azure credentials or
  services recover.

Successful responses contain one read-only, short-lived Azure Blob SAS URL per
published artifact part. Clients download the bytes directly from Blob Storage.

**Error envelope is flat** — `{"error": "max_activations", "max": 2}` — not
the portal's `{error:{code,message,requestId}}`. This is deliberate: the
shipped desktop client parses the flat shape, and changing it would only help
builds released after the change while breaking every installed one. The
`/admin/licenses` route is the one exception, since no desktop code calls it.

## Deferred: purchase webhooks

The reference implementation also had `/webhook/purchase` (Stripe + Lemon
Squeezy, HMAC-verified, idempotent via a `purchase_events` table) to mint
license keys automatically on payment. **Not ported in this PR** — needs
payment-provider credentials and a license-delivery target decided first.
Until then, `POST /admin/licenses` is how a key gets issued: an operator
confirms payment out of band and mints.

## Runbook: keys, D1, domains

**The private key never lives in any repo.** Keep the PEM and the generated
secrets files outside the checkout with restricted permissions. Retain the
private key only in your approved secrets manager after bootstrap.

### 1. Generate keys (in `Trackdub-gated`)

```bash
mkdir -p ~/trackdub-keys-tmp
dotnet run --project tools/Trackdub.Licensing.Tooling -- \
  generate-key trackdub-prod-2026-08b ~/trackdub-keys-tmp
dotnet run --project tools/Trackdub.Licensing.Tooling -- \
  generate-key trackdub-staging-2026-08b ~/trackdub-keys-tmp
```

Production and staging must use **different** keys — a staging-signed token
must never verify against the production trust ring.

### 2. Prepare separate secrets files (first bootstrap)

Do not run `cf workers secrets update` before the first deployment: that
command requires the named Worker to already exist. Instead, package each
Worker's signing key and a separate admin token in a private JSON file and
include it in the initial deploy in step 4.

Run from a shell with `jq` and `openssl`. Keep the generated admin tokens in
your approved secrets manager for later operator calls.

```bash
(
  set -euo pipefail
  umask 077
  for environment in prod staging; do
    pem="$HOME/trackdub-keys-tmp/trackdub-${environment}-2026-08b.private.pem"
    openssl rand -hex 32 | jq -eR --rawfile signing_key "$pem" \
      '{SIGNING_KEY: $signing_key, ADMIN_API_TOKEN: .}' \
      > "$HOME/trackdub-keys-tmp/activation-${environment}.secrets.json"
  done
)
```

For a Worker that already exists, `cf workers secrets update` can update an
existing secret independently. Do not use that shortcut to rotate a signing
key out of sequence with its public key and key ID.

`SIGNING_KEY_ID` is **not** a secret — it's a public identifier that appears
in every issued token's plaintext claims. It's set as a `bindings.text(...)` entry in
`cloudflare.config.ts` (`activationWorker` / `activationStagingWorker`); update it
there (and redeploy) as the last step of key rotation, once the trust ring's
`CurrentKeyId` has already been flipped to the new key.

### 3. Apply migrations

D1 databases already provisioned: `trackdub_activation`
(`f95337b1-aff5-455d-a0f9-3293211b1727`) and `trackdub_activation_staging`
(`d694b5d9-3c04-4534-a9cd-6892967fb5ee`).

```bash
npm run db:migrate:activation:remote
npm run db:migrate:activation:staging:remote
```

### 4. Deploy

This is what actually creates the `activate.trackdub.com` /
`activate.trackdub.dev` DNS records and TLS certs — Workers Custom Domains
(`custom_domain: true` in the `routes` config) provision both automatically
on deploy, given an active zone with no conflicting CNAME already on that
hostname.

```bash
npm run deploy:activation -- --secrets-file "$HOME/trackdub-keys-tmp/activation-prod.secrets.json"
npm run deploy:activation:staging -- --secrets-file "$HOME/trackdub-keys-tmp/activation-staging.secrets.json"
```

**This ordering (deploy before trust ring) is only correct for a first-time
bootstrap, where no shipped desktop build trusts anything yet — there's no
live key to protect.** For a real future rotation of an already-trusted key,
reverse it: run step 5's `add-key` first (adding the new key without
`--make-current` and shipping a new desktop release containing it), and only
flip `SIGNING_KEY_ID` + redeploy here once that release has actually reached
users — otherwise the server would start signing tokens with a `kid` no
installed build can resolve yet. Note that even doing step 5 immediately
before step 4 doesn't fully protect a live rotation on its own: `trust.json`
is baked into each desktop build at package time, not fetched live, so the
real lead time that matters is "a new desktop release has shipped and been
adopted," not the few seconds between these two commands.

### 5. Add the public key to the desktop trust ring (in `Trackdub-gated`)

```bash
dotnet run --project tools/Trackdub.Licensing.Tooling -- add-key \
  src/Trackdub.App.Avalonia/Licensing/production/trackdub.trust.json \
  --key-id trackdub-prod-2026-08b \
  --public-key ~/trackdub-keys-tmp/trackdub-prod-2026-08b.public.pem \
  --issuer https://activate.trackdub.com \
  --audience trackdub-license-prod \
  --activation-endpoint https://activate.trackdub.com/activate \
  --production --not-before $(date -u +%Y-%m-%dT%H:%M:%SZ) --make-current
```

Keep any prior key's entry in the ring — don't delete a key that may have
signed a still-valid token.

### 6. Clean up the temporary secret material

After saving the secrets in the approved secrets manager and verifying the
deployment, clean up the two temporary secrets JSON files along with the
private PEMs. Treat every copy of these files as credential material.

### Verifying end to end

```bash
curl -sS -X POST https://activate.trackdub.com/admin/licenses \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"email":"you@example.com"}'
# -> {"licenseKey": "TDUB-...", "licenseId": "..."}
```

Then, with `Trackdub-gated` built in Release configuration, set
`TRACKDUB_ACTIVATION_URL=https://activate.trackdub.dev` (staging) and
activate through Settings → License. Reaching Pro tier confirms the full
chain: Worker signs with `kid` → desktop resolves that `kid` through the real
trust ring → signature verifies. No unit test on either side covers that
chain alone — this manual check is the actual gate before pointing
production traffic (and `verify-release`) at the `.com` deployment.

### Local testing with a Debug desktop build

A Debug `Trackdub-gated` build ignores `trackdub.trust.json` and uses the built-in
development ring (`TrustRingConfiguration.Development()`): key `dev-2026-07`, issuer
`trackdub://dev-activation`, audience `trackdub-license-dev`. Run this Worker locally as
that issuer, signing with the private half of that ring's public key
(`DefaultDevPublicKeyPem`). That private key is dev-only and must never be a production
key. Generate one with `Trackdub.Licensing.Tooling generate-key` (or any P-256 PKCS#8
keypair), put the public half in `DefaultDevPublicKeyPem`, and add the private half to
the git-ignored `.dev.vars` as one line with `\n` escapes. The Worker also refuses to boot
without `ADMIN_API_TOKEN` (at least 16 characters); any local-only string works, and if
`.dev.vars` already has one for the portal Worker, reuse it. Never use the production token:

```
SIGNING_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
ADMIN_API_TOKEN="any-local-only-string-of-16-or-more-characters"
```

Then, in this repo:

```bash
npm run db:migrate:activation:local     # local-only D1; never touches the remote database
npm run db:seed:activation:dev-license  # row for the fixed dev key, tier pro
npm run dev:activation:local            # http://127.0.0.1:8787, APP_ENV=development, ALLOW_DEV_LICENSES=true
```

Start the Debug desktop with `TRACKDUB_ACTIVATION_URL=http://127.0.0.1:8787` and activate
`TDUB-DEV-UNLIMITED-LOCAL` in Settings → License. The dev key skips the machine cap, and a
Release build rejects its tokens because the production ring degrades `dev_unlimited` to Free.

`dev:activation:local` overrides the production config's vars from the command line, so it
only works with `--local` bindings. `ALLOW_DEV_LICENSES` is refused when `APP_ENV=production`.
