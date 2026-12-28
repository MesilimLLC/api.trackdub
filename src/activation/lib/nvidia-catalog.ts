import type { LicenseFeature } from "@/activation/lib/features";

/**
 * Server-side catalog of NVIDIA artifacts that live in the private
 * `nvidia-restricted` container. It carries blob names and part counts only.
 * SHA-256 and size come from the desktop's signed manifest, never from here.
 *
 * Status semantics:
 *  - `disabled`: refused with `artifact_disabled`. Every artifact starts here
 *    because per-artifact redistribution rights are not confirmed.
 *  - `restricted-allowlist`: evaluation asset, available only to licenses that
 *    also hold `nvidia_restricted_eval`.
 *  - `enabled`: redistribution confirmed. Flipping an artifact to `enabled` is
 *    its own reviewed commit that references the license record.
 */
export type NvidiaArtifactStatus = "enabled" | "disabled" | "restricted-allowlist";
export type NvidiaDisabledReason = "redistribution_unconfirmed" | "blocked";

export interface NvidiaArtifact {
  /** Blob name without the `.partNNN` suffix, inside the restricted container. */
  blobBase: string;
  /** Number of `.partNNN` blobs. 0 means no blob has been published. */
  partCount: number;
  /** Product feature the license must hold. */
  feature: Extract<LicenseFeature, "nvidia_studio_voice" | "nvidia_lipsync">;
  status: NvidiaArtifactStatus;
  /** Reported with `artifact_disabled` when `status` is `disabled`. */
  disabledReason: NvidiaDisabledReason;
  /** Per-artifact license record ids that gate enablement. */
  recordIds: readonly string[];
}

export type NvidiaCatalog = Readonly<Record<string, NvidiaArtifact>>;

const LIPSYNC_VERSION = "1.2.1.0";
const AFX_VERSION = "3.0.0";
/** 256 MiB parts; AFX archives are published as 10 parts each. */
const AFX_PART_COUNT = 10;

function lipsync(suffix: string, extension: "zip" | "tar.gz"): [string, NvidiaArtifact] {
  return [
    `maxine-lipsync-${LIPSYNC_VERSION}-${suffix}`,
    {
      blobBase: `maxine-lipsync/${LIPSYNC_VERSION}/${suffix}.${extension}`,
      // Filled in when the packages are built and verified.
      partCount: 0,
      feature: "nvidia_lipsync",
      status: "disabled",
      disabledReason: "redistribution_unconfirmed",
      recordIds: [],
    },
  ];
}

function afx(arch: string): [string, NvidiaArtifact] {
  return [
    `afx-studio-voice-${AFX_VERSION}-${arch}`,
    {
      blobBase: `afx/${AFX_VERSION}/${arch}.zip`,
      partCount: AFX_PART_COUNT,
      feature: "nvidia_studio_voice",
      status: "disabled",
      disabledReason: "redistribution_unconfirmed",
      recordIds: [],
    },
  ];
}

export const NVIDIA_CATALOG: NvidiaCatalog = Object.fromEntries([
  lipsync("libs-windows-x64", "zip"),
  lipsync("libs-windows-arm64", "zip"),
  lipsync("libs-linux-x64", "tar.gz"),
  ...["sm75", "sm86", "sm89", "sm100"].map((sm) => lipsync(`models-windows-x64-${sm}`, "zip")),
  lipsync("models-windows-arm64-sm121", "zip"),
  ...["sm75", "sm80", "sm86", "sm89", "sm90", "sm100", "sm120"].map((sm) =>
    lipsync(`models-linux-x64-${sm}`, "tar.gz"),
  ),
  ...["turing", "ampere", "ada", "blackwell"].map(afx),
  [
    "afx-speaker-focus-ea",
    {
      blobBase: "afx/speaker-focus-ea/speaker-focus-ea.zip",
      // No blob is uploaded for this evaluation asset.
      partCount: 0,
      feature: "nvidia_studio_voice",
      status: "restricted-allowlist",
      disabledReason: "blocked",
      recordIds: [],
    },
  ],
]);

const ARTIFACT_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,127}$/;

export function isWellFormedArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_PATTERN.test(value);
}

export function partBlobNames(artifact: NvidiaArtifact): string[] {
  return Array.from(
    { length: artifact.partCount },
    (_, i) => `${artifact.blobBase}.part${String(i + 1).padStart(3, "0")}`,
  );
}
