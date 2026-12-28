import { Hono } from "hono";
import { loadAzureSigningSettings } from "@/activation/config";
import { SigningUnavailableError } from "@/activation/lib/azure-token";
import { signBlobUrls, type AzureSigningConfig } from "@/activation/lib/azure-sas";
import { lookupLicenseByKey } from "@/activation/lib/license-lookup";
import {
  NVIDIA_CATALOG,
  isWellFormedArtifactId,
  partBlobNames,
  type NvidiaCatalog,
} from "@/activation/lib/nvidia-catalog";
import { activationError, isValidFingerprint, isValidKey } from "@/activation/lib/respond";
import { logger } from "@/lib/logger";
import type { ActivationBindings, ActivationEnv } from "@/activation/types";

/**
 * POST /nvidia/authorize: returns short-lived, read-only, per-blob Azure SAS
 * URLs for one restricted NVIDIA artifact. The desktop downloads from Blob
 * directly; this Worker never proxies artifact bytes.
 *
 * Entitlement is READ-ONLY with respect to seats: the device must already hold
 * an active activation (created by /activate). Nothing here writes to
 * `activations`, so a download never consumes a seat, and a device without an
 * active activation is refused rather than activated. No seat helper from
 * `seats.ts` is imported on purpose.
 *
 * Check order, first failure wins: body, license exists, not revoked, paid
 * tier, device activated, artifact in catalog, catalog status, feature flag and
 * allowlist, then sign. Neither the license key nor signed URLs are logged.
 */
const RETRY_AFTER_SECONDS = "30";

async function readSigningConfig(env: ActivationBindings): Promise<AzureSigningConfig> {
  const settings = loadAzureSigningSettings(env);
  const binding = env.AZURE_NVIDIA_SAS_SIGNER_CLIENT_SECRET;
  if (!settings || !binding) throw new SigningUnavailableError("signing is not configured");
  let clientSecret: string;
  try {
    clientSecret = await binding.get();
  } catch {
    throw new SigningUnavailableError("signer secret could not be read");
  }
  if (!clientSecret) throw new SigningUnavailableError("signer secret is empty");
  return { ...settings, clientSecret };
}

export function createNvidiaRoute(catalog: NvidiaCatalog = NVIDIA_CATALOG): Hono<ActivationEnv> {
  const route = new Hono<ActivationEnv>();

  route.post("/authorize", async (c) => {
    let body: { key?: unknown; fingerprint?: unknown; artifact_id?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return activationError(c, "invalid_key", 400);
    }
    const { key, fingerprint, artifact_id: artifactId } = body ?? {};
    if (!isValidKey(key)) return activationError(c, "invalid_key", 400);
    if (!isValidFingerprint(fingerprint)) return activationError(c, "invalid_fingerprint", 400);
    if (!isWellFormedArtifactId(artifactId)) return activationError(c, "invalid_artifact", 400);

    const license = await lookupLicenseByKey(c.env.DB, key);
    if (!license) return activationError(c, "invalid_key", 400);
    if (license.status === "revoked") return activationError(c, "key_revoked", 403);
    if (license.tier !== "pro") return activationError(c, "license_not_paid", 403);

    const activation = await c.env.DB.prepare(
      "SELECT 1 AS present FROM activations WHERE license_id = ? AND fingerprint_hash = ? AND status = 'active'",
    )
      .bind(license.id, fingerprint)
      .first<{ present: number }>();
    if (!activation) return activationError(c, "device_not_activated", 403);

    const artifact = Object.hasOwn(catalog, artifactId) ? catalog[artifactId] : undefined;
    if (!artifact) return activationError(c, "artifact_not_found", 404);

    if (artifact.status === "disabled") {
      return activationError(c, "artifact_disabled", 403, { reason: artifact.disabledReason });
    }

    const featureRows = await c.env.DB.prepare("SELECT feature FROM license_features WHERE license_id = ?")
      .bind(license.id)
      .all<{ feature: string }>();
    const features = new Set((featureRows.results ?? []).map((row) => row.feature));
    if (!features.has(artifact.feature)) {
      return activationError(c, "feature_not_enabled", 403, { feature: artifact.feature });
    }
    if (artifact.status === "restricted-allowlist" && !features.has("nvidia_restricted_eval")) {
      return activationError(c, "artifact_restricted", 403);
    }

    const blobs = partBlobNames(artifact);
    if (blobs.length === 0) {
      // Nothing published for this artifact; never sign an empty or guessed blob.
      return activationError(c, "artifact_disabled", 403, { reason: "blocked" });
    }

    try {
      const signed = await signBlobUrls(await readSigningConfig(c.env), blobs);
      return c.json(
        {
          artifact_id: artifactId,
          expires_at: signed.expiresAt,
          parts: signed.blobs.map((part, i) => ({ index: i + 1, blob: part.blob, url: part.url })),
        },
        200,
      );
    } catch (err) {
      if (err instanceof SigningUnavailableError) {
        logger.warn("nvidia signing unavailable", {
          requestId: c.get("requestId"),
          reason: err.message,
        });
        c.header("Retry-After", RETRY_AFTER_SECONDS);
        return activationError(c, "signing_unavailable", 503);
      }
      throw err;
    }
  });

  return route;
}

export const nvidia = createNvidiaRoute();
