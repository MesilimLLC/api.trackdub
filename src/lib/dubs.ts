import { LANGUAGES } from "@/lib/languages";

/** Portal `JobStatus` string values. Keep in sync with portal.trackdub useJobs. */
export const DUB_JOB_STATUSES = [
  "Queued",
  "Running",
  "Completed",
  "Failed",
  "Cancelled",
] as const;

export type DubJobStatus = (typeof DUB_JOB_STATUSES)[number];

export const TERMINAL_DUB_STATUSES: readonly DubJobStatus[] = [
  "Completed",
  "Failed",
  "Cancelled",
];

export const CANCELLABLE_DUB_STATUSES: readonly DubJobStatus[] = ["Queued", "Running"];

/** Match portal FileDropZone allowed extensions. */
export const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ".mp4",
  ".mkv",
  ".mov",
  ".avi",
  ".webm",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
]);

/**
 * Files that we serve as downloads. The type follows from the name: the content type that is stored with an object was
 * set by a job, and must not decide how a browser treats the file.
 */
const DOWNLOAD_CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".srt": "application/x-subrip",
};

/** Limit of `/api/dubs/upload`, whose files pass through the Worker. Larger files go directly to S3. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Limit of direct uploads. The portal advertises 5 GB. */
export const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

/** Size of every part of a direct upload but the last (S3 needs at least 5 MiB). */
export const UPLOAD_PART_BYTES = 64 * 1024 * 1024;

const LANGUAGE_CODES = new Set(LANGUAGES.map((l) => l.code));

export function isKnownLanguageCode(code: string): boolean {
  return LANGUAGE_CODES.has(code);
}

export function isDubJobStatus(value: string): value is DubJobStatus {
  return (DUB_JOB_STATUSES as readonly string[]).includes(value);
}

export function mediaExtension(fileName: string): string {
  const idx = fileName.lastIndexOf(".");
  if (idx < 0) return "";
  return fileName.slice(idx).toLowerCase();
}

export function isAllowedMediaFileName(fileName: string): boolean {
  return ALLOWED_MEDIA_EXTENSIONS.has(mediaExtension(fileName));
}

/** Strip path separators and control chars from an uploaded file name. A long name keeps its extension. */
export function sanitizeFileName(fileName: string): string {
  const base = fileName.replace(/[/\\]/g, "_").replace(/[^\w.\- ()[\]]+/g, "_").trim();
  if (!base || base === "." || base === "..") return "upload.bin";
  const extension = mediaExtension(base);
  return base.length <= 200 ? base : base.slice(0, 200 - extension.length).trim() + extension;
}

export function uploadObjectKey(userId: string, uploadId: string, fileName: string): string {
  return `uploads/${userId}/${uploadId}/${sanitizeFileName(fileName)}`;
}

/**
 * Decode percent-encoding repeatedly so `%2e%2e` / double-encoding cannot hide
 * `..` segments. Malformed encoding fails closed.
 */
function decodeObjectKeyFully(objectKey: string): string | null {
  let current = objectKey;
  for (let i = 0; i < 8; i++) {
    try {
      const next = decodeURIComponent(current.replace(/\+/g, "%20"));
      if (next === current) return current;
      current = next;
    } catch {
      return null;
    }
  }
  // Still changing after many passes → treat as hostile.
  return null;
}

export function hasUnsafePathSegments(path: string): boolean {
  return path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * True when the object key is under this user's upload prefix (path-traversal safe).
 *
 * Upload keys we mint are plain ASCII (`uploads/{userId}/{uuid}/{file}`). Reject
 * percent-encoding, path segments equal to `.`/`..`, backslashes, and any key
 * that does not keep that shape after full URI decode / slash normalization.
 * Filenames may contain `..` as a substring (e.g. `take..01.wav`); only whole
 * segments equal to `..` are treated as traversal.
 */
export function isOwnedUploadPath(userId: string, objectKey: string): boolean {
  if (!userId || !objectKey) return false;
  if (objectKey.includes("\0") || objectKey.includes("\\")) return false;
  if (/\p{Surrogate}/u.test(objectKey)) return false; // half a character: can't be encoded in a URL
  // Our minted keys never use percent-encoding; encoded forms are hostile.
  if (objectKey.includes("%") || objectKey.includes("+")) return false;
  if (objectKey.startsWith("/") || hasUnsafePathSegments(objectKey)) return false;

  const decoded = decodeObjectKeyFully(objectKey);
  if (decoded === null) return false;

  const normalized = decoded.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (normalized !== objectKey) return false;
  if (normalized.startsWith("/") || normalized.includes("\0")) return false;
  if (hasUnsafePathSegments(normalized)) return false;

  const prefix = `uploads/${userId}/`;
  if (!normalized.startsWith(prefix)) return false;

  // Expected shape: uploads/{userId}/{uploadId}/{fileName}[+ optional deeper]
  const rest = normalized.split("/").slice(2);
  return rest.length >= 2;
}

/** Early reject when Content-Length already exceeds the stated file-byte cap. */
export function contentLengthExceedsUploadLimit(
  contentLengthHeader: string | undefined,
): boolean {
  if (contentLengthHeader === undefined || contentLengthHeader === "") return false;
  const n = Number(contentLengthHeader);
  return Number.isFinite(n) && n > MAX_UPLOAD_BYTES;
}

/** Response headers for a download, or null if we don't serve this kind of file. */
export function downloadHeaders(
  projectName: string,
  objectKey: string,
): { "content-type": string; "content-disposition": string } | null {
  const extension = mediaExtension(objectKey);
  const contentType = DOWNLOAD_CONTENT_TYPES[extension];
  if (!contentType) return null;
  const safeName = projectName.replace(/[^\w.\- ]+/g, "_").slice(0, 80) || "output";
  return {
    "content-type": contentType,
    "content-disposition": `attachment; filename="${safeName}${extension}"`,
  };
}

/** Size of each part of a direct upload, in order. */
export function uploadPartSizes(fileSize: number): number[] {
  const count = Math.ceil(fileSize / UPLOAD_PART_BYTES);
  return Array.from({ length: count }, (_, i) => Math.min(UPLOAD_PART_BYTES, fileSize - i * UPLOAD_PART_BYTES));
}

export interface DubJobRow {
  id: string;
  projectName: string;
  sourceLanguage: string;
  targetLanguage: string;
  status: string;
  inputMediaPath: string;
  outputMediaPath: string | null;
  progressPercent: number;
  currentStage: string | null;
  errorMessage: string | null;
  durationSeconds: number | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  subtitlesPath: string | null;
}

/** CamelCase DTO matching portal `DubJobApiDto` / CreateJobPage expectations. */
export function toDubJobDto(row: DubJobRow) {
  return {
    id: row.id,
    jobId: row.id,
    projectName: row.projectName,
    sourceLanguage: row.sourceLanguage,
    targetLanguage: row.targetLanguage,
    status: row.status,
    inputMediaPath: row.inputMediaPath,
    outputMediaPath: row.outputMediaPath,
    hasSubtitles: row.subtitlesPath !== null,
    progressPercent: row.progressPercent,
    currentStage: row.currentStage,
    errorMessage: row.errorMessage,
    durationSeconds: row.durationSeconds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}
