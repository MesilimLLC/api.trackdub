import { Hono } from "hono";
import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { createDb } from "@/db/client";
import { appConfig, dubJobs, entitlements, idempotency, usageRecords } from "@/db/schema";
import { admit } from "@/domain/admission";
import { requireAuth } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import { ApiError } from "@/lib/errors";
import { isDubProcessorReady } from "@/lib/capabilities";
import { AwsError, UPLOAD_ERRORS } from "@/lib/aws";
import { DubPipeline, settleIfNotSubmitted } from "@/lib/dub-pipeline";
import {
  CANCELLABLE_DUB_STATUSES,
  DUB_JOB_STATUSES,
  contentLengthExceedsUploadLimit,
  downloadHeaders,
  isAllowedMediaFileName,
  isDubJobStatus,
  isKnownLanguageCode,
  isOwnedUploadPath,
  MAX_DIRECT_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  toDubJobDto,
  UPLOAD_PART_BYTES,
  uploadObjectKey,
  uploadPartSizes,
  type DubJobStatus,
} from "@/lib/dubs";
import type { AppEnv } from "@/types/env";

/**
 * Portal cloud dub job API.
 *
 * Routes match portal.trackdub OpenAPI + CreateJobPage / FileDropZone /
 * useJobs expectations. Auth is session-cookie via requireAuth.
 *
 * Media is in a private S3 bucket, and AWS Batch runs the jobs (src/lib/dub-pipeline.ts).
 * These routes never report progress or results that a job didn't produce.
 */
export const dubs = new Hono<AppEnv>({ strict: false });

dubs.use("*", requireAuth);

const createJobSchema = z
  .object({
    projectName: z.string().trim().min(1).max(128),
    sourceLanguage: z.string().trim().min(2).max(16),
    targetLanguage: z.string().trim().min(2).max(16),
    inputMediaPath: z.string().trim().min(1).max(1024),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((body, ctx) => {
    if (!isKnownLanguageCode(body.sourceLanguage)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sourceLanguage"],
        message: "Unknown source language code",
      });
    }
    if (!isKnownLanguageCode(body.targetLanguage)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetLanguage"],
        message: "Unknown target language code",
      });
    }
    if (body.sourceLanguage === body.targetLanguage) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetLanguage"],
        message: "Source and target language must differ",
      });
    }
  });

const listQuerySchema = z.object({
  status: z.string().optional(),
});

function requireUser(c: { get: (k: "user") => AppEnv["Variables"]["user"] }) {
  const user = c.get("user");
  if (!user) throw ApiError.unauthorized();
  return user;
}

async function loadOwnedJob(db: ReturnType<typeof createDb>, userId: string, jobId: string) {
  const rows = await db
    .select()
    .from(dubJobs)
    .where(and(eq(dubJobs.id, jobId), eq(dubJobs.userId, userId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw ApiError.notFound("Job not found");
  return row;
}

/** A claim without a job is in flight until this old, then abandoned. */
const CLAIM_LEASE_MS = 60 * 1000;

/** Returns the job a reused idempotency key already created, releasing stale claims. */
async function findIdempotentJob(
  db: ReturnType<typeof createDb>,
  userId: string,
  idemId: string,
) {
  const [claim] = await db
    .select()
    .from(idempotency)
    .where(and(eq(idempotency.id, idemId), eq(idempotency.userId, userId)))
    .limit(1);
  if (!claim) return undefined;
  const [job] = await db
    .select()
    .from(dubJobs)
    .where(and(eq(dubJobs.id, claim.jobId), eq(dubJobs.userId, userId)))
    .limit(1);
  if (job) return job;
  if (Date.now() - claim.createdAt.getTime() < CLAIM_LEASE_MS) {
    throw ApiError.conflict("Idempotency key is being used by another request");
  }
  // Stale claim pointing at a nonexistent job: release it so the retry proceeds.
  await db
    .delete(idempotency)
    .where(and(eq(idempotency.id, idemId), eq(idempotency.jobId, claim.jobId)));
  return undefined;
}

async function findActiveJob(
  db: ReturnType<typeof createDb>,
  userId: string,
  job: { inputMediaPath: string; sourceLanguage: string; targetLanguage: string },
) {
  const [active] = await db
    .select()
    .from(dubJobs)
    .where(
      and(
        eq(dubJobs.userId, userId),
        eq(dubJobs.inputMediaPath, job.inputMediaPath),
        eq(dubJobs.sourceLanguage, job.sourceLanguage),
        eq(dubJobs.targetLanguage, job.targetLanguage),
        inArray(dubJobs.status, [...CANCELLABLE_DUB_STATUSES]),
        isNotNull(dubJobs.batchState), // as in the unique index: jobs from before the integration never run
      ),
    )
    .limit(1);
  return active;
}

/** Points the key at `jobId`, or returns the job a concurrent request already claimed it for. */
async function claimIdempotencyKey(
  db: ReturnType<typeof createDb>,
  userId: string,
  idemId: string,
  jobId: string,
  now: Date,
) {
  try {
    await db.insert(idempotency).values({ id: idemId, userId, jobId, createdAt: now, updatedAt: now });
  } catch {
    const existing = await findIdempotentJob(db, userId, idemId);
    if (existing) return existing;
    throw ApiError.conflict("Idempotency key is being used by another request");
  }
  return undefined;
}

async function releaseIdempotencyKey(db: ReturnType<typeof createDb>, idemId: string, jobId: string) {
  await db.delete(idempotency).where(and(eq(idempotency.id, idemId), eq(idempotency.jobId, jobId)));
}

/**
 * Inserts the job if it is within quota, or returns the identical active job that a concurrent request inserted
 * first. The quota is part of the insert, so parallel requests can't all pass it.
 */
async function insertJob(
  db: ReturnType<typeof createDb>,
  userId: string,
  body: z.infer<typeof createJobSchema>,
  { id, idemId, now, withinQuota }: { id: string; idemId: string | null; now: Date; withinQuota: SQL | undefined },
) {
  // A request that lost its claim must not insert: another one may be creating this key's job.
  const holdsClaim = idemId
    ? sql`exists (select 1 from ${idempotency} where ${idempotency.id} = ${idemId} and ${idempotency.jobId} = ${id})`
    : sql`true`;
  let inserted: { id: string }[];
  try {
    inserted = await db.all<{ id: string }>(sql`
      insert into ${dubJobs}
        (id, user_id, project_name, source_language, target_language, status, input_media_path,
         progress_percent, batch_state, batch_state_at, created_at, updated_at)
      select ${id}, ${userId}, ${body.projectName}, ${body.sourceLanguage}, ${body.targetLanguage}, 'Queued',
        ${body.inputMediaPath}, 0, 'submit', ${now.getTime()}, ${now.getTime()}, ${now.getTime()}
      where (${withinQuota ?? sql`true`}) and ${holdsClaim}
      on conflict do nothing
      returning id
    `);
  } catch (err) {
    // Never leave a claim pointing at a job that does not exist.
    if (idemId) await releaseIdempotencyKey(db, idemId, id);
    throw err;
  }
  if (inserted.length > 0) return undefined;

  const active = await findActiveJob(db, userId, body);
  if (idemId) {
    if (active) {
      await db
        .update(idempotency)
        .set({ jobId: active.id, updatedAt: now })
        .where(and(eq(idempotency.id, idemId), eq(idempotency.jobId, id)));
    } else {
      await releaseIdempotencyKey(db, idemId, id);
    }
  }
  if (!active) {
    await enforceAdmission(db, userId, now); // throws if it was the quota that stopped the insert
    throw ApiError.conflict("The job could not be created. Please try again.");
  }
  return active;
}

/**
 * Throws when the configured quotas or billing refuse a new job. Returns the quota condition the insert must
 * still meet. No config row means no limits.
 */
async function enforceAdmission(db: ReturnType<typeof createDb>, userId: string, now: Date) {
  const [cfgRow] = await db
    .select()
    .from(appConfig)
    .where(eq(appConfig.id, "global"))
    .limit(1);
  if (!cfgRow) return;
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const active = and(
    eq(dubJobs.userId, userId),
    inArray(dubJobs.status, [...CANCELLABLE_DUB_STATUSES]),
    isNotNull(dubJobs.batchState), // jobs from before the Batch integration never run
  );
  const today = and(eq(dubJobs.userId, userId), gte(dubJobs.createdAt, dayStart));
  const activeRows = await db.select({ count: sql<number>`count(*)` }).from(dubJobs).where(active);
  const todayRows = await db.select({ count: sql<number>`count(*)` }).from(dubJobs).where(today);
  let entitlement: { allowsJobs: boolean; plan: string } | undefined;
  if (cfgRow.billingEnabled) {
    const [ent] = await db
      .select()
      .from(entitlements)
      .where(eq(entitlements.id, userId))
      .limit(1);
    if (ent) entitlement = { allowsJobs: ent.allowsJobs, plan: ent.plan };
  }
  const decision = admit({
    // Invite-only accounts are created unverified and there is no verification flow,
    // so passing the stored flag would refuse every user.
    emailVerified: true,
    active: Number(activeRows[0]?.count ?? 0),
    createdToday: Number(todayRows[0]?.count ?? 0),
    limits: { maxActive: cfgRow.maxActive, maxPerDay: cfgRow.maxPerDay },
    billing: {
      enabled: cfgRow.billingEnabled,
      ...(entitlement ? { entitlement } : {}),
    },
  });
  if (!decision.allow) {
    throw new ApiError(403, "ADMISSION_DENIED", `Job not admitted: ${decision.reason}.`, {
      reason: decision.reason,
      ...(decision.plan ? { plan: decision.plan } : {}),
    });
  }
  return sql`(select count(*) from ${dubJobs} where ${active}) < ${cfgRow.maxActive}
    and (select count(*) from ${dubJobs} where ${today}) < ${cfgRow.maxPerDay}`;
}

/** For routes that work without new jobs being accepted, such as downloads. */
function requirePipeline(env: AppEnv["Bindings"]): DubPipeline {
  const pipeline = DubPipeline.from(env);
  if (!pipeline) throw ApiError.serviceUnavailable("Cloud dubbing is not configured");
  return pipeline;
}

function requireIntake(env: AppEnv["Bindings"], consequence: string): DubPipeline {
  if (!isDubProcessorReady(env)) {
    throw ApiError.serviceUnavailable(`Cloud dubbing processing is not available; ${consequence}`);
  }
  return requirePipeline(env);
}

/**
 * POST /api/dubs/upload — multipart field `file`.
 * Response: `{ filePath }` (portal FileDropZone). Larger files need a direct upload (`/uploads`).
 */
dubs.post("/upload", async (c) => {
  const user = requireUser(c);

  const pipeline = requireIntake(c.env, "media was not uploaded");

  // Cap at MAX_UPLOAD_BYTES (not + framing slack). Multipart overhead means
  // Content-Length is a slightly stricter early reject than file.size alone.
  if (contentLengthExceedsUploadLimit(c.req.header("content-length"))) {
    throw ApiError.payloadTooLarge("Upload exceeds the 100 MB Worker limit");
  }

  let body: Awaited<ReturnType<typeof c.req.parseBody>>;
  try {
    body = await c.req.parseBody({ all: true });
  } catch {
    throw ApiError.badRequest("Malformed multipart body");
  }
  const file = body["file"];
  if (!(file instanceof File)) {
    throw ApiError.badRequest('Expected multipart field "file"');
  }

  if (!isAllowedMediaFileName(file.name)) {
    throw ApiError.unsupportedMediaType("Unsupported media file type");
  }
  if (file.size <= 0) {
    throw ApiError.badRequest("Empty file");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw ApiError.payloadTooLarge("Upload exceeds the 100 MB Worker limit");
  }

  const uploadId = crypto.randomUUID();
  const objectKey = uploadObjectKey(user.id, uploadId, file.name);
  await pipeline.aws.putObject(objectKey, file, "application/octet-stream");

  return c.json(
    {
      filePath: objectKey,
      fileName: file.name,
      fileSize: file.size,
    },
    200,
  );
});

// --- Direct uploads: the browser sends the parts to S3, and this API only signs them ---
//
// Nothing is stored about an upload here. Its key contains the user's ID, and the bucket deletes unfinished uploads.

const createUploadSchema = z.object({
  fileName: z.string().min(1).max(1024),
  fileSize: z.number().int().min(1).max(MAX_DIRECT_UPLOAD_BYTES),
});

const uploadSchema = z.object({
  filePath: z.string().min(1).max(1024),
  uploadId: z.string().min(1).max(1024), // S3 doesn't say which characters it can have
});

const partNumberSchema = z.number().int().min(1).max(MAX_DIRECT_UPLOAD_BYTES / UPLOAD_PART_BYTES);

const signPartsSchema = uploadSchema.extend({
  fileSize: createUploadSchema.shape.fileSize,
  partNumbers: z.array(partNumberSchema).min(1).max(20),
});

const completeUploadSchema = uploadSchema.extend({
  parts: z
    .array(
      z.object({
        partNumber: partNumberSchema,
        etag: z.string().regex(/^"?[A-Za-z0-9-]{1,128}"?$/),
      }),
    )
    .min(1)
    .refine((parts) => parts.every((part, i) => i === 0 || part.partNumber > parts[i - 1]!.partNumber), {
      message: "Parts must be in ascending order",
    }),
});

const PART_URL_SECONDS = 60 * 60;
const DOWNLOAD_URL_SECONDS = 15 * 60;

function requireOwnedUpload(userId: string, filePath: string): void {
  if (!isOwnedUploadPath(userId, filePath)) {
    throw ApiError.badRequest("filePath is not an upload owned by this user");
  }
}

/** POST /api/dubs/uploads — start a direct upload of up to 5 GB. */
dubs.post("/uploads", validate("json", createUploadSchema), async (c) => {
  const user = requireUser(c);
  const { fileName, fileSize } = c.get("valid_json");
  const { aws } = requireIntake(c.env, "no upload was started");
  if (!isAllowedMediaFileName(fileName)) {
    throw ApiError.unsupportedMediaType("Unsupported media file type");
  }

  const filePath = uploadObjectKey(user.id, crypto.randomUUID(), fileName);
  const uploadId = await aws.createMultipartUpload(filePath, "application/octet-stream");
  return c.json(
    { filePath, uploadId, partSize: UPLOAD_PART_BYTES, partCount: uploadPartSizes(fileSize).length },
    201,
  );
});

/**
 * POST /api/dubs/uploads/parts — URLs to PUT parts to. The size of each part is signed, so a URL can't be used to
 * store more than that.
 */
dubs.post("/uploads/parts", validate("json", signPartsSchema), async (c) => {
  const user = requireUser(c);
  const { filePath, uploadId, fileSize, partNumbers } = c.get("valid_json");
  const { aws } = requireIntake(c.env, "nothing was uploaded");
  requireOwnedUpload(user.id, filePath);

  const sizes = uploadPartSizes(fileSize);
  const parts = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const size = sizes[partNumber - 1];
      if (size === undefined) throw ApiError.badRequest(`The file has no part ${partNumber}`);
      const url = await aws.presign("PUT", filePath, PART_URL_SECONDS, {
        query: { partNumber: String(partNumber), uploadId },
        headers: { "content-length": String(size) },
      });
      return { partNumber, size, url };
    }),
  );
  return c.json({ parts, expiresInSeconds: PART_URL_SECONDS });
});

/** POST /api/dubs/uploads/complete — assemble the parts. Can be repeated. Same response as `/upload`. */
dubs.post("/uploads/complete", validate("json", completeUploadSchema), async (c) => {
  const user = requireUser(c);
  const { filePath, uploadId, parts } = c.get("valid_json");
  const { aws } = requirePipeline(c.env);
  requireOwnedUpload(user.id, filePath);

  try {
    await aws.completeMultipartUpload(filePath, uploadId, parts);
  } catch (err) {
    if (!(err instanceof AwsError) || err.uncertain || !UPLOAD_ERRORS.has(err.code)) throw err;
    // The upload no longer exists if an earlier request completed it
    if (err.code !== "NoSuchUpload" || (await aws.objectSize(filePath)) === null) {
      throw ApiError.badRequest(`The upload could not be completed (${err.code})`);
    }
  }
  const fileSize = await aws.objectSize(filePath);
  if (fileSize === null) throw ApiError.serviceUnavailable("The upload could not be verified");
  return c.json({ filePath, fileName: filePath.split("/").at(-1), fileSize });
});

/** POST /api/dubs/uploads/abort — discard an unfinished upload. */
dubs.post("/uploads/abort", validate("json", uploadSchema), async (c) => {
  const user = requireUser(c);
  const { filePath, uploadId } = c.get("valid_json");
  const { aws } = requirePipeline(c.env);
  requireOwnedUpload(user.id, filePath);
  await aws.abortMultipartUpload(filePath, uploadId);
  return c.json({ aborted: true });
});

/**
 * GET /api/dubs — list jobs for the session user.
 * Optional `?status=` filter (portal JobStatus string).
 */
dubs.get("/", validate("query", listQuerySchema), async (c) => {
  const user = requireUser(c);
  const { status } = c.get("valid_query");
  const db = createDb(c.env.DB);

  let filterStatus: DubJobStatus | undefined;
  if (status && status !== "All") {
    if (!isDubJobStatus(status)) {
      throw ApiError.badRequest(`Invalid status filter. Expected one of: ${DUB_JOB_STATUSES.join(", ")}`);
    }
    filterStatus = status;
  }

  const where =
    filterStatus === undefined
      ? eq(dubJobs.userId, user.id)
      : and(eq(dubJobs.userId, user.id), eq(dubJobs.status, filterStatus));

  const items = await db
    .select()
    .from(dubJobs)
    .where(where)
    .orderBy(desc(dubJobs.createdAt));

  const countRow = await db
    .select({ count: sql<number>`count(*)` })
    .from(dubJobs)
    .where(where);
  const totalCount = Number(countRow[0]?.count ?? items.length);

  return c.json({
    items: items.map(toDubJobDto),
    totalCount,
  });
});

/**
 * POST /api/dubs — create a job from a prior upload and submit it to Batch.
 * Portal CreateJobPage posts JSON and navigates to `/jobs/${jobId}`.
 *
 * Repeating the request while the job is active returns that job (200) instead of paying for a second one.
 */
dubs.post("/", validate("json", createJobSchema), async (c) => {
  const user = requireUser(c);
  const body = c.get("valid_json");
  const db = createDb(c.env.DB);

  const pipeline = requireIntake(c.env, "no job was created");

  // Idempotent submission: a reused key returns the original job unchanged.
  const now = new Date();
  let idemId: string | null = null;
  if (body.idempotencyKey) {
    idemId = createHash("sha256").update(`${user.id}\u0000${body.idempotencyKey}`).digest("hex");
    const existing = await findIdempotentJob(db, user.id, idemId);
    if (existing) return c.json(toDubJobDto(existing), 200);
  }

  if (!isOwnedUploadPath(user.id, body.inputMediaPath)) {
    throw ApiError.badRequest("inputMediaPath is not an upload owned by this user");
  }
  if (!pipeline.presetFor(body.targetLanguage)) {
    throw ApiError.badRequest("Cloud dubbing does not support this target language yet");
  }
  if ((await pipeline.aws.objectSize(body.inputMediaPath)) === null) {
    throw ApiError.badRequest("inputMediaPath does not exist in media storage");
  }

  // A repeat of an active job costs nothing, so it is answered before any quota can refuse it.
  const duplicate = await findActiveJob(db, user.id, body);
  if (duplicate) {
    // A concurrent request may have claimed the key for another job first.
    const claimed = idemId && (await claimIdempotencyKey(db, user.id, idemId, duplicate.id, now));
    return c.json(toDubJobDto(claimed || duplicate), 200);
  }

  const withinQuota = await enforceAdmission(db, user.id, now);

  const id = crypto.randomUUID();
  if (idemId) {
    const existing = await claimIdempotencyKey(db, user.id, idemId, id, now);
    if (existing) return c.json(toDubJobDto(existing), 200);
  }

  const active = await insertJob(db, user.id, body, { id, idemId, now, withinQuota });
  if (active) return c.json(toDubJobDto(active), 200);

  await pipeline.submit(id);
  const row = await loadOwnedJob(db, user.id, id);
  return c.json(toDubJobDto(row), 201);
});

/**
 * GET /api/dubs/:jobId — with live progress while the job runs.
 */
dubs.get("/:jobId", async (c) => {
  const user = requireUser(c);
  const jobId = c.req.param("jobId");
  const db = createDb(c.env.DB);
  const row = await loadOwnedJob(db, user.id, jobId);
  const current = await DubPipeline.from(c.env)?.refreshProgress(row);
  return c.json(toDubJobDto(current ?? row));
});

/**
 * DELETE /api/dubs/:jobId — cancel Queued or Running.
 * Status check is in the UPDATE WHERE so a concurrent Completer cannot lose
 * the race and get overwritten to Cancelled. The Batch job is stopped after
 * that; if it can't be stopped now, the schedule tries again.
 */
dubs.delete("/:jobId", async (c) => {
  const user = requireUser(c);
  const jobId = c.req.param("jobId");
  const db = createDb(c.env.DB);

  // Ownership 404 before attempting cancel.
  await loadOwnedJob(db, user.id, jobId);

  const now = new Date();
  const cancel = db
    .update(dubJobs)
    .set({
      status: "Cancelled",
      updatedAt: now,
      completedAt: now,
      currentStage: null,
      batchState: settleIfNotSubmitted,
    })
    .where(
      and(
        eq(dubJobs.id, jobId),
        eq(dubJobs.userId, user.id),
        inArray(dubJobs.status, [...CANCELLABLE_DUB_STATUSES]),
      ),
    )
    .returning();
  // The usage record is written in the same transaction: cancel makes the job terminal and no worker event follows.
  const recordUsage = db
    .insert(usageRecords)
    .select(
      db
        .select({
          id: dubJobs.id,
          userId: dubJobs.userId,
          source: dubJobs.sourceLanguage,
          target: dubJobs.targetLanguage,
          inputSeconds: sql<number | null>`null`.as("input_seconds"),
          finalStatus: dubJobs.status,
          createdAt: sql<Date>`${now.getTime()}`.as("created_at"),
          updatedAt: sql<Date>`${now.getTime()}`.as("updated_at"),
        })
        .from(dubJobs)
        .where(and(eq(dubJobs.id, jobId), eq(dubJobs.userId, user.id), eq(dubJobs.status, "Cancelled"))),
    )
    .onConflictDoNothing();
  const [cancelled] = await db.batch([cancel, recordUsage]);

  const updated = cancelled[0];
  if (!updated) {
    const current = await loadOwnedJob(db, user.id, jobId);
    throw ApiError.badRequest(`Cannot cancel a job in status ${current.status}`);
  }

  await DubPipeline.from(c.env)?.stop(updated);

  return c.json(toDubJobDto(updated));
});

const downloadQuerySchema = z.object({
  file: z.enum(["video", "subtitles"]).default("video"),
});

async function loadOutput(env: AppEnv["Bindings"], userId: string, jobId: string, file: "video" | "subtitles") {
  const row = await loadOwnedJob(createDb(env.DB), userId, jobId);
  if (row.status !== "Completed") throw ApiError.conflict("Job not completed");
  const key = file === "subtitles" ? row.subtitlesPath : row.outputMediaPath;
  if (!key) throw ApiError.notFound("Download not available");
  const headers = downloadHeaders(row.projectName, key);
  if (!headers) throw ApiError.unsupportedMediaType("Download is not a supported media type");
  return { key, headers };
}

/**
 * GET /api/dubs/:jobId/download — stream the completed output through this Worker.
 * Portal treats 404 as missing output and 409 as not completed.
 */
dubs.get("/:jobId/download", validate("query", downloadQuerySchema), async (c) => {
  const user = requireUser(c);
  const { key, headers } = await loadOutput(c.env, user.id, c.req.param("jobId"), c.get("valid_query").file);
  const object = await requirePipeline(c.env).aws.getObject(key);
  if (!object) throw ApiError.notFound("Download not available");

  const response = new Headers({ ...headers, "x-content-type-options": "nosniff", "cache-control": "private" });
  for (const name of ["content-length", "etag"]) {
    const value = object.headers.get(name);
    if (value) response.set(name, value);
  }
  return new Response(object.body, { status: 200, headers: response });
});

/**
 * GET /api/dubs/:jobId/download-url — a short-lived URL to download the output directly from S3. For large files.
 * It is returned as JSON because `fetch` with credentials can't follow a redirect to S3.
 */
dubs.get("/:jobId/download-url", validate("query", downloadQuerySchema), async (c) => {
  const user = requireUser(c);
  const { key, headers } = await loadOutput(c.env, user.id, c.req.param("jobId"), c.get("valid_query").file);
  const { aws } = requirePipeline(c.env);
  if ((await aws.objectSize(key)) === null) throw ApiError.notFound("Download not available");
  const url = await aws.presign("GET", key, DOWNLOAD_URL_SECONDS, {
    query: {
      "response-content-type": headers["content-type"],
      "response-content-disposition": headers["content-disposition"],
    },
  });
  c.header("cache-control", "no-store");
  return c.json({ url, expiresInSeconds: DOWNLOAD_URL_SECONDS });
});
