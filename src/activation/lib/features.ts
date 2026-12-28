/**
 * Server-side license features. A feature is enabled for a license when a row
 * exists in `license_features`. `nvidia_restricted_eval` is the explicit
 * allowlist flag for evaluation assets whose redistribution is not authorized;
 * it is required in addition to the product flag.
 */
export const LICENSE_FEATURES = [
  "nvidia_studio_voice",
  "nvidia_lipsync",
  "nvidia_restricted_eval",
] as const;

export type LicenseFeature = (typeof LICENSE_FEATURES)[number];

export function isLicenseFeature(value: string): value is LicenseFeature {
  return (LICENSE_FEATURES as readonly string[]).includes(value);
}
