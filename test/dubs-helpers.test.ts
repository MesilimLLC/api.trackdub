import { describe, it, expect } from "vitest";
import {
  MAX_DIRECT_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  UPLOAD_PART_BYTES,
  contentLengthExceedsUploadLimit,
  downloadHeaders,
  isOwnedUploadPath,
  uploadObjectKey,
  uploadPartSizes,
} from "@/lib/dubs";

describe("isOwnedUploadPath", () => {
  const userId = "user-abc";

  it("accepts minted upload keys for the owner", () => {
    const key = uploadObjectKey(userId, "upload-1", "clip.wav");
    expect(isOwnedUploadPath(userId, key)).toBe(true);
  });

  it("shortens long names without losing the extension or ending the key with a space", () => {
    const name = uploadObjectKey(userId, "upload-1", `${"a".repeat(195)} long episode.mp4`).split("/").pop()!;
    expect(name).toBe(`${"a".repeat(195)}.mp4`);
    expect(uploadObjectKey(userId, "upload-1", `${"a".repeat(300)}.mkv`).split("/").pop()).toHaveLength(200);
  });

  it("accepts filenames that contain .. as a substring, not a path segment", () => {
    expect(isOwnedUploadPath(userId, `uploads/${userId}/upload-1/take..01.wav`)).toBe(true);
  });

  it("rejects malformed Unicode, but not characters outside the BMP", () => {
    expect(isOwnedUploadPath(userId, `uploads/${userId}/upload-1/\ud800.wav`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}/upload-1/\u{1f600}.wav`)).toBe(true);
  });

  it("rejects another user's prefix", () => {
    expect(isOwnedUploadPath(userId, "uploads/other/upload-1/clip.wav")).toBe(false);
  });

  it("rejects plain .. traversal segments", () => {
    expect(isOwnedUploadPath(userId, `uploads/${userId}/../secrets/key`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}/a/../../etc/passwd`)).toBe(false);
  });

  it("rejects URL-encoded .. and / bypasses", () => {
    expect(isOwnedUploadPath(userId, `uploads/${userId}/%2e%2e/secrets`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}/%2E%2E/%2e%2e/x`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}/a%2fb%2f..%2f..%2fetc/passwd`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads%2f${userId}%2fok%2fclip.wav`)).toBe(false);
  });

  it("rejects double-encoded traversal", () => {
    // %252e%252e → %2e%2e → ..
    expect(isOwnedUploadPath(userId, `uploads/${userId}/%252e%252e/x`)).toBe(false);
  });

  it("rejects backslashes, empty segments, and absolute keys", () => {
    expect(isOwnedUploadPath(userId, `uploads/${userId}/a\\..\\b`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}//clip.wav`)).toBe(false);
    expect(isOwnedUploadPath(userId, `/uploads/${userId}/a/clip.wav`)).toBe(false);
    expect(isOwnedUploadPath(userId, `uploads/${userId}/only-one-segment`)).toBe(false);
  });
});

describe("contentLengthExceedsUploadLimit", () => {
  it("rejects Content-Length above MAX_UPLOAD_BYTES with no framing slack", () => {
    expect(contentLengthExceedsUploadLimit(String(MAX_UPLOAD_BYTES))).toBe(false);
    expect(contentLengthExceedsUploadLimit(String(MAX_UPLOAD_BYTES + 1))).toBe(true);
    expect(contentLengthExceedsUploadLimit(String(MAX_UPLOAD_BYTES + 1024 * 1024))).toBe(true);
  });

  it("ignores missing or non-numeric headers", () => {
    expect(contentLengthExceedsUploadLimit(undefined)).toBe(false);
    expect(contentLengthExceedsUploadLimit("")).toBe(false);
    expect(contentLengthExceedsUploadLimit("nope")).toBe(false);
  });
});

describe("downloadHeaders", () => {
  it("derives the type and the file name from the object key", () => {
    expect(downloadHeaders("My dub", "tasks/a/output/dub.mp4")).toEqual({
      "content-type": "video/mp4",
      "content-disposition": 'attachment; filename="My dub.mp4"',
    });
    expect(downloadHeaders("x", "a/dub.webm")?.["content-type"]).toBe("video/webm");
    expect(downloadHeaders("x", "a/dub.srt")?.["content-type"]).toBe("application/x-subrip");
  });

  it("keeps the project name from changing the header", () => {
    expect(downloadHeaders('a"; filename="b.exe\r\nx: y', "dub.mp4")?.["content-disposition"]).toBe(
      'attachment; filename="a_ filename_b.exe_x_ y.mp4"',
    );
  });

  it("refuses files that aren't media", () => {
    expect(downloadHeaders("x", "a/dub.html")).toBeNull();
    expect(downloadHeaders("x", "a/dub")).toBeNull();
    expect(downloadHeaders("x", "a/dub.constructor")).toBeNull();
  });
});

describe("uploadPartSizes", () => {
  it("covers the whole file", () => {
    expect(uploadPartSizes(1)).toEqual([1]);
    expect(uploadPartSizes(UPLOAD_PART_BYTES)).toEqual([UPLOAD_PART_BYTES]);
    expect(uploadPartSizes(2 * UPLOAD_PART_BYTES + 7)).toEqual([UPLOAD_PART_BYTES, UPLOAD_PART_BYTES, 7]);
    expect(uploadPartSizes(MAX_DIRECT_UPLOAD_BYTES)).toHaveLength(80);
  });
});
