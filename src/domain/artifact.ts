export const DEFAULT_ARTIFACT_PREFIX = 'runs/';

export function normalizeArtifactPrefix(prefix?: string): string {
  const p = (prefix ?? DEFAULT_ARTIFACT_PREFIX).trim();
  if (!p) return DEFAULT_ARTIFACT_PREFIX;
  return p.endsWith('/') ? p : `${p}/`;
}

/**
 * True only when `key` is a non-traversing object under the job's own prefix
 * (`<prefix><jobId>/...`). Prevents a forged worker event from pointing at
 * another job's/tenant's artifacts.
 */
export function isJobScopedArtifactKey(jobId: string, key: string, prefix?: string): boolean {
  if (!jobId || !key) return false;
  if (key.includes('\\') || key.startsWith('/')) return false;
  const base = `${normalizeArtifactPrefix(prefix)}${jobId}/`;
  if (!key.startsWith(base)) return false;
  const rel = key.slice(base.length);
  if (rel.length === 0) return false;
  // Reject traversal by path segment, not substring: `dub..mp4` is a valid
  // literal S3 key name, while `..` as a whole segment is not.
  return rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}
