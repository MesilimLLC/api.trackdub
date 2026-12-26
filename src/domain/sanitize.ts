const REDACTED = "[redacted]";

const JWT = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g;
const BEARER = /\bBearer\s+[^\s"',;]+/gi;
const SIGNED_PARAM =
  /([?&;])(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Amz-Algorithm|X-Amz-Date|X-Amz-Expires|X-Amz-SignedHeaders|Signature|AWSAccessKeyId|Expires|Policy|Key-Pair-Id)=[^&\s"'<>]*/gi;

const S3_URI = /\bs3a?:\/\/[^\s"'<>]*/gi;
const ARN = /\barn:[A-Za-z0-9-]*:[^\s"'<>,;]*/g;
const S3_HOST =
  /\b(?:[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\.)?s3[.-](?:dualstack\.)?(?:[a-z0-9-]+\.)?amazonaws\.com(?:\.cn)?(?:\/[^\s"'<>]*)?/gi;
const BUCKET_WORD = /\b(bucket)\s+(?:named\s+)?["'`]?[a-z0-9][a-z0-9.-]{2,62}["'`]?/gi;
const WIN_PATH = /\b[A-Za-z]:[\\/][^\s"'<>|*?:]*/g;
const UNC_PATH = /\\\\[^\s"'<>\\]+(?:\\[^\s"'<>\\]+)*/g;
const POSIX_PATH = /(?<![A-Za-z0-9:/])\/(?:[A-Za-z0-9._@~+-]+\/)+[A-Za-z0-9._@~+-]*/g;
// Single-segment absolute paths such as `/tmp` (POSIX_PATH needs an interior
// slash, so it missed these).
const ABS_SINGLE = /(?<![A-Za-z0-9:/])\/[A-Za-z0-9._@~+-]+(?![A-Za-z0-9._@~+-])/g;
// Relative paths with a file extension, such as `src/config/app.json`.
const REL_PATH =
  /(?<![A-Za-z0-9._@~+-])(?:[A-Za-z0-9._@~+-]+\/)+[A-Za-z0-9._@~+-]+\.[A-Za-z0-9]{1,8}\b/g;
const HOME_PATH = /(?<![A-Za-z0-9])~\/[^\s"'<>]*/g;
// A whole line is a frame only if it ends like one: a file position, `(native)` or `(<anonymous>)`.
const STACK_FRAME_LINE = /^[ \t]*at\s+(?:.*[\\/.>]\S*:\d+(?::\d+)?\)?|.*\((?:native|<anonymous>)\))[ \t]*$/gm;
const STACK_FRAME_INLINE = /\bat\s+(?:async\s+)?[^\s()]+\s+\([^)]*\)/g;
const STACK_FRAME_BARE = /\bat\s+[^\s()]*[\\/][^\s()]*:\d+(?::\d+)?/g;

/** Strips paths, ARNs, bucket names and stack frames from text shown to users. */
export function userSafeMessage(raw: string): string {
  let s = String(raw ?? "");
  s = s.replace(STACK_FRAME_LINE, "");
  s = s.replace(STACK_FRAME_INLINE, "");
  s = s.replace(STACK_FRAME_BARE, "");
  s = s.replace(S3_URI, REDACTED);
  s = s.replace(ARN, REDACTED);
  s = s.replace(S3_HOST, REDACTED);
  s = s.replace(BUCKET_WORD, "$1 " + REDACTED);
  s = s.replace(UNC_PATH, REDACTED);
  s = s.replace(WIN_PATH, REDACTED);
  s = s.replace(HOME_PATH, REDACTED);
  s = s.replace(POSIX_PATH, REDACTED);
  s = s.replace(REL_PATH, REDACTED);
  s = s.replace(ABS_SINGLE, REDACTED);
  s = s.replace(/\n{2,}/g, "\n").trim();
  return s;
}

/** Strips presigned query signatures, bearer tokens and JWTs from text sent to logs. */
export function redactForLog(raw: string): string {
  let s = String(raw ?? "");
  s = s.replace(SIGNED_PARAM, `$1$2=${REDACTED}`);
  s = s.replace(BEARER, `Bearer ${REDACTED}`);
  s = s.replace(JWT, REDACTED);
  return s;
}
