import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { loadDubConfig, type DubConfig } from "@/config/env";
import { createDb, type Database } from "@/db/client";
import { dubJobs } from "@/db/schema";
import { Aws, AwsError, type BatchJob } from "@/lib/aws";
import { CANCELLABLE_DUB_STATUSES, hasUnsafePathSegments, mediaExtension } from "@/lib/dubs";
import { logger } from "@/lib/logger";
import type { Bindings } from "@/types/env";

/**
 * Runs dub jobs on AWS Batch.
 *
 * D1 says who owns a job and what the user sees; Batch says what happened to it. Callbacks, the schedule and requests
 * all do the same thing: read the job's current state from Batch and apply it. So lost, repeated and reordered events
 * make no difference, and a job that has ended in D1 never changes again.
 *
 * Batch can't detect a repeated submission. Therefore the attempt is recorded before the request is sent, and when its
 * outcome is unknown, the job is looked up by its name before it may be submitted again.
 */

type DubJob = typeof dubJobs.$inferSelect;

const MINUTE = 60_000;
/** A submission without a recorded outcome is looked up after this time. The request itself times out much earlier. */
const LOOKUP_AFTER_MS = 2 * MINUTE;
/** If the lookup finds nothing for this long, Batch didn't accept the job, and it is submitted again. */
const RESUBMIT_AFTER_MS = 10 * MINUTE;
const GIVE_UP_AFTER_MS = 60 * MINUTE;
/** Batch keeps finished jobs for at least 7 days. */
const LOST_AFTER_MS = 24 * 60 * MINUTE;
/** The input's URL must outlive the wait in the queue and every attempt of the job. */
const INPUT_URL_SECONDS = 3 * 24 * 60 * 60;
/** Portal pages poll their job. Its progress is read from S3 at most this often. */
const PROGRESS_MAX_AGE_MS = 5_000;

/** trackdub-cloud doesn't send notifications for jobs that were stopped with this reason. */
const CANCEL_REASON = "Cancelled by user";

const JOB_NAME_PREFIX = "dub-";
const ACTIVE = [...CANCELLABLE_DUB_STATUSES];

/** Stages of the CLI's pipeline (`StageNames` in Trackdub), to turn progress in a stage into progress of the job. */
const PIPELINE_STAGES = 9;

const releaseSchema = z.object({ releaseId: z.string().max(64) }).nullish().catch(null);

const progressSchema = z.object({
  jobId: z.string(),
  stage: z.string().max(64).nullish(),
  percentComplete: z.number().min(0).max(100).nullish(),
  completedStages: z.array(z.string()).catch([]),
  release: releaseSchema,
});

/** The worker uploads `complete.json` last, after it has verified the dub (trackdub-cloud, scripts/docker/README.md). */
const completionSchema = z.object({
  schemaVersion: z.literal(1),
  status: z.literal("succeeded"),
  jobId: z.string(),
  batchJobId: z.string(),
  release: releaseSchema,
  artifacts: z.array(
    z.object({
      // A job can write anything into its own prefix: its paths must not lead to another one
      path: z.string().min(1).max(512).refine((path) => !hasUnsafePathSegments(path) && !/\p{Surrogate}/u.test(path)),
      kind: z.string(),
    }),
  ),
  output: z.object({ container: z.number().nullish(), video: z.number().nullish(), audio: z.number().nullish() }),
});

export class DubPipeline {
  private readonly db: Database;

  constructor(
    env: Bindings,
    private readonly config: DubConfig,
    readonly aws: Aws = new Aws(config),
  ) {
    this.db = createDb(env.DB);
  }

  /** Null while cloud dubbing isn't configured. */
  static from(env: Bindings): DubPipeline | null {
    const config = loadDubConfig(env);
    return config && new DubPipeline(env, config);
  }

  presetFor(targetLanguage: string): string | undefined {
    return this.config.presets.get(targetLanguage);
  }

  // --- Submission ---

  /** Submits a job in the state `submit`. Never throws for a failed request: the schedule continues from there. */
  async submit(id: string): Promise<void> {
    const [job] = await this.db
      .update(dubJobs)
      .set({ batchState: "submitting", batchStateAt: new Date() })
      .where(and(eq(dubJobs.id, id), eq(dubJobs.batchState, "submit"), eq(dubJobs.status, "Queued")))
      .returning();
    if (!job) return; // cancelled, or submitted by another request

    const preset = this.presetFor(job.targetLanguage);
    if (!preset) {
      return this.fail(job, "This target language is not available for cloud dubbing.", {}, unchanged(job));
    }

    let batchJobId: string;
    try {
      batchJobId = await this.aws.submitJob({
        jobName: JOB_NAME_PREFIX + job.id,
        parameters: {
          INPUT_MEDIA_FILENAME: `source${mediaExtension(job.inputMediaPath)}`,
          SOURCE_LANG: job.sourceLanguage,
          TARGET_LANG: job.targetLanguage,
          PRESET: preset,
          SUBTITLE_FMT: "srt",
        },
        environment: {
          JOB_ID: job.id,
          INPUT_URL: await this.aws.presign("GET", job.inputMediaPath, INPUT_URL_SECONDS),
        },
      });
    } catch (err) {
      logFailure("job submission failed", job.id, err);
      if (!(err instanceof AwsError) || err.uncertain) return; // stays `submitting`
      if (err.status === 400 && !err.throttled) {
        // Unless the event of an earlier submission has arrived meanwhile
        return this.fail(job, "The job could not be started. Please try again later.", {}, unchanged(job));
      }
      await this.moveBatchState(job.id, "submitting", "submit", eq(dubJobs.status, "Queued"));
      return;
    }
    try {
      await this.adopt(job.id, batchJobId);
    } catch (err) {
      logFailure("recording a submission failed", job.id, err); // found again by its name
    }
  }

  /** Records the ID of the job in Batch. Stops the Batch job if this job already has another one, or was cancelled. */
  private async adopt(id: string, batchJobId: string): Promise<DubJob | null> {
    await this.db
      .update(dubJobs)
      .set({ batchJobId, batchState: "submitted", batchStateAt: new Date() })
      .where(
        and(eq(dubJobs.id, id), isNull(dubJobs.batchJobId), inArray(dubJobs.batchState, ["submit", "submitting"])),
      );
    const job = await this.load(id);
    if (job?.batchJobId !== batchJobId) {
      logger.warn("stopping a duplicate Batch job", { jobId: id, batchJobId });
      await this.aws.terminateJob(batchJobId, `${CANCEL_REASON}: duplicate`);
      return null;
    }
    if (job.status === "Cancelled") await this.stop(job);
    return job;
  }

  // --- Cancellation ---

  /**
   * Stops the Batch job of a cancelled job, and a second one if it was submitted twice.
   * If that fails now, the schedule tries again.
   */
  async stop(job: DubJob, ended = false): Promise<void> {
    if (job.batchState !== "submitted" || !job.batchJobId) return;
    try {
      if (!ended) await this.aws.terminateJob(job.batchJobId, CANCEL_REASON);
      for (const other of await this.findOthers(JOB_NAME_PREFIX + job.id, job.batchJobId)) {
        if (!hasEnded(other)) await this.aws.terminateJob(other.jobId, CANCEL_REASON);
      }
      await this.moveBatchState(job.id, "submitted", "settled");
    } catch (err) {
      logFailure("job termination failed", job.id, err);
    }
  }

  // --- State ---

  /** For EventBridge: false if the job isn't one of this environment's. */
  async syncBatchJob(batchJobId: string): Promise<boolean> {
    const [batchJob] = await this.aws.describeJobs([batchJobId]);
    if (!batchJob) return false;
    if (batchJob.status === "FAILED" && batchJob.jobName.startsWith(JOB_NAME_PREFIX)) {
      const job = await this.load(batchJob.jobName.slice(JOB_NAME_PREFIX.length));
      // If it was submitted twice, the other Batch job can still give a dub
      if (job?.batchState && !job.batchJobId) await this.applyAll(await this.aws.findJobs(batchJob.jobName));
    }
    return this.apply(batchJob);
  }

  /** For the Batch jobs of one job. The first one applied is kept: a dub rather than a failure. */
  private async applyAll(batchJobIds: string[]): Promise<void> {
    if (batchJobIds.length === 0) return;
    const batchJobs = await this.aws.describeJobs(batchJobIds);
    for (const batchJob of batchJobs.sort((a, b) => preference(a) - preference(b))) await this.apply(batchJob);
  }

  /** Applies the current state of a Batch job. */
  private async apply(batchJob: BatchJob): Promise<boolean> {
    if (!batchJob.jobName.startsWith(JOB_NAME_PREFIX)) return false;
    let job = await this.load(batchJob.jobName.slice(JOB_NAME_PREFIX.length));
    if (!job?.batchState) return false;
    const finished = hasEnded(batchJob);

    if (job.batchJobId !== batchJob.jobId) {
      // Not checked for a recorded job: it stays this environment's when new jobs go to another queue
      if (!batchJob.jobQueue.endsWith(`/${this.config.jobQueue}`)) return false;
      // Batch reported the job before its ID was recorded, or a submission was repeated
      if (finished && job.batchJobId) return true;
      if (job.batchJobId && ACTIVE.includes(job.status as (typeof ACTIVE)[number])) {
        // Before this one is stopped as a duplicate: if the recorded one has failed, this one takes over
        const [recorded] = await this.aws.describeJobs([job.batchJobId]);
        if (recorded?.status === "FAILED") await this.apply(recorded);
      }
      job = await this.adopt(job.id, batchJob.jobId);
      if (!job) return true;
    }
    if (job.batchState === "settled") return true;
    if (!ACTIVE.includes(job.status as (typeof ACTIVE)[number])) {
      await this.stop(job, finished);
      return true;
    }
    await this.applyStatus(job, batchJob);
    return true;
  }

  private async applyStatus(job: DubJob, batchJob: BatchJob): Promise<void> {
    const taskId = latestTaskId(batchJob);
    const recorded = eq(dubJobs.batchJobId, batchJob.jobId); // another one can take over meanwhile
    switch (batchJob.status) {
      case "SUCCEEDED":
        await this.complete(job, batchJob, taskId);
        break;
      case "FAILED": {
        const [other] = await this.findOthers(batchJob.jobName, batchJob.jobId);
        if (other && other.status !== "FAILED") {
          await this.updateActive(job.id, { batchJobId: other.jobId }, recorded);
          await this.applyStatus({ ...job, batchJobId: other.jobId }, other);
        } else await this.failFrom(job, batchJob, taskId);
        break;
      }
      case "RUNNING":
        if (job.status !== "Running" || job.batchTaskId !== taskId) {
          await this.updateActive(
            job.id,
            { status: "Running", batchTaskId: taskId, progressPercent: 0, currentStage: null },
            recorded,
          );
        }
        break;
      default: // waiting, also before another attempt
        if (job.status !== "Queued") {
          await this.updateActive(job.id, { status: "Queued", progressPercent: 0, currentStage: null }, recorded);
        }
    }
  }

  /** If a job was submitted twice: the Batch jobs that aren't recorded. One can still give a dub, or already has. */
  private async findOthers(jobName: string, recordedId: string): Promise<BatchJob[]> {
    const others = (await this.aws.findJobs(jobName)).filter((jobId) => jobId !== recordedId);
    if (others.length === 0) return [];
    return (await this.aws.describeJobs(others)).sort((a, b) => preference(a) - preference(b));
  }

  private async failFrom(job: DubJob, batchJob: BatchJob, taskId: string | null): Promise<void> {
    const progress = taskId ? await this.readProgress(job.id, taskId).catch(() => null) : null;
    const releaseId = progress?.release?.releaseId;
    logger.warn("dub job failed", {
      jobId: job.id,
      batchJobId: batchJob.jobId,
      releaseId,
      exitCode: lastExitCode(batchJob),
      statusReason: batchJob.statusReason,
    });
    await this.fail(
      job,
      failureMessage(batchJob),
      { batchTaskId: taskId, releaseId: releaseId ?? job.releaseId },
      eq(dubJobs.batchJobId, batchJob.jobId),
    );
  }

  private async complete(job: DubJob, batchJob: BatchJob, taskId: string | null): Promise<void> {
    const recorded = eq(dubJobs.batchJobId, batchJob.jobId); // another one can take over meanwhile
    const prefix = taskId && `${this.taskPrefix(taskId)}/output`;
    const raw = prefix ? await this.aws.getJson(`${prefix}/complete.json`) : null;
    const completion = completionSchema.safeParse(raw).data;
    const video = completion?.artifacts.filter((artifact) => artifact.kind === "video") ?? [];

    if (completion?.jobId !== job.id || completion.batchJobId !== batchJob.jobId || video.length !== 1) {
      logger.error("a job succeeded without a valid complete.json", {
        jobId: job.id,
        batchJobId: batchJob.jobId,
        found: raw !== null,
      });
      // Missing can also mean that this Worker lacks a permission, so leave some time to correct that
      if (raw === null && Date.now() - (batchJob.stoppedAt ?? 0) < GIVE_UP_AFTER_MS) return;
      return this.fail(job, "Dubbing failed. Please try again.", { batchTaskId: taskId }, recorded);
    }

    const subtitles = completion.artifacts.find((artifact) => artifact.kind === "subtitle");
    const { container, video: videoSeconds, audio } = completion.output;
    const now = new Date();
    await this.updateActive(
      job.id,
      {
        status: "Completed",
        progressPercent: 100,
        currentStage: null,
        outputMediaPath: `${prefix}/${video[0]!.path}`,
        subtitlesPath: subtitles ? `${prefix}/${subtitles.path}` : null,
        durationSeconds: Math.round(container ?? videoSeconds ?? audio ?? 0) || null,
        batchTaskId: taskId,
        releaseId: completion.release?.releaseId ?? null,
        batchState: "settled",
        batchStateAt: now,
        completedAt: now,
      },
      recorded,
    );
  }

  private async fail(job: DubJob, errorMessage: string, values: Partial<DubJob> = {}, condition?: SQL): Promise<void> {
    const now = new Date();
    await this.updateActive(
      job.id,
      {
        ...values,
        status: "Failed",
        currentStage: null,
        errorMessage,
        batchState: "settled",
        batchStateAt: now,
        completedAt: now,
      },
      condition,
    );
  }

  /** Reads the progress of a running job, unless it was read a moment ago. Returns the current row. */
  async refreshProgress(job: DubJob): Promise<DubJob> {
    if (job.status !== "Running" || !job.batchTaskId) return job;
    if (Date.now() - job.updatedAt.getTime() < PROGRESS_MAX_AGE_MS) return job;
    try {
      const progress = await this.readProgress(job.id, job.batchTaskId).catch((err) => {
        logFailure("reading the progress failed", job.id, err);
        return null;
      });
      const [updated] = await this.db
        .update(dubJobs)
        // Also without progress: `updatedAt` limits how often S3 is asked
        .set({ ...(progress && progressValues(job, progress)), updatedAt: new Date() })
        .where(
          and(eq(dubJobs.id, job.id), eq(dubJobs.status, "Running"), eq(dubJobs.batchTaskId, job.batchTaskId)),
        )
        .returning();
      return updated ?? (await this.load(job.id)) ?? job;
    } catch (err) {
      logFailure("recording the progress failed", job.id, err);
      return job;
    }
  }

  private async readProgress(id: string, taskId: string) {
    const raw = await this.aws.getJson(`${this.taskPrefix(taskId)}/progress.json`);
    const progress = progressSchema.safeParse(raw).data;
    return progress?.jobId === id ? progress : null;
  }

  // --- Schedule ---

  /** Moves every unfinished job forward. Covers lost events, failed requests and Workers that stopped halfway. */
  async reconcile(): Promise<void> {
    const jobs = await this.db
      .select()
      .from(dubJobs)
      .where(inArray(dubJobs.batchState, ["submit", "submitting", "submitted"]));

    const submitted = jobs.filter((job) => job.batchState === "submitted");
    for (let i = 0; i < submitted.length; i += 100) {
      const chunk = submitted.slice(i, i + 100);
      await this.attempt("reading Batch jobs failed", null, async () => {
        const batchJobs = await this.aws.describeJobs(chunk.map((job) => job.batchJobId!));
        for (const job of chunk) {
          const batchJob = batchJobs.find((candidate) => candidate.jobId === job.batchJobId);
          await this.attempt("reconciling a job failed", job.id, async () => {
            if (batchJob) await this.apply(batchJob);
            else if (age(job.batchStateAt) > LOST_AFTER_MS) await this.giveUp(job);
          });
        }
      });
    }

    for (const job of jobs) {
      if (job.batchState === "submitted") continue;
      await this.attempt("reconciling a submission failed", job.id, async () => {
        if (job.batchState === "submitting") await this.resolveSubmission(job);
        else if (age(job.createdAt) > GIVE_UP_AFTER_MS) await this.giveUp(job);
        else await this.submit(job.id);
      });
    }
  }

  private async resolveSubmission(job: DubJob): Promise<void> {
    if (age(job.batchStateAt) < LOOKUP_AFTER_MS) return;
    const found = await this.aws.findJobs(JOB_NAME_PREFIX + job.id);
    if (found.length > 0) {
      await this.applyAll(found);
    } else if (age(job.batchStateAt) > RESUBMIT_AFTER_MS) {
      if (job.status !== "Queued") await this.moveBatchState(job.id, "submitting", "settled", unchanged(job));
      else if (age(job.createdAt) > GIVE_UP_AFTER_MS) await this.giveUp(job);
      else {
        // Not if it was cancelled meanwhile: `submitting` keeps looking for a Batch job to stop
        await this.moveBatchState(job.id, "submitting", "submit", and(unchanged(job), eq(dubJobs.status, "Queued")));
        await this.submit(job.id);
      }
    }
  }

  private async giveUp(job: DubJob): Promise<void> {
    logger.error("giving up on a job", { jobId: job.id, batchState: job.batchState, batchJobId: job.batchJobId });
    await this.fail(job, "The job could not be run. Please try again later.", {}, unchanged(job));
    await this.moveBatchState(job.id, job.batchState!, "settled", unchanged(job)); // if it was cancelled
  }

  private async attempt(message: string, jobId: string | null, action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      logFailure(message, jobId, err);
    }
  }

  // --- D1 ---

  private async load(id: string): Promise<DubJob | null> {
    return (await this.db.select().from(dubJobs).where(eq(dubJobs.id, id)).limit(1))[0] ?? null;
  }

  /** The condition is part of the update, so that a job that was cancelled or has ended meanwhile stays as it is. */
  private async updateActive(id: string, values: Partial<DubJob>, condition?: SQL): Promise<void> {
    await this.db
      .update(dubJobs)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(dubJobs.id, id), inArray(dubJobs.status, ACTIVE), condition));
  }

  private async moveBatchState(
    id: string,
    from: NonNullable<DubJob["batchState"]>,
    to: NonNullable<DubJob["batchState"]>,
    condition?: SQL,
  ): Promise<void> {
    await this.db
      .update(dubJobs)
      .set({ batchState: to, batchStateAt: new Date() })
      .where(and(eq(dubJobs.id, id), eq(dubJobs.batchState, from), condition));
  }

  private taskPrefix(taskId: string): string {
    return `tasks/${this.config.jobRoleId}:${taskId}`;
  }
}

/** For the cancelling UPDATE: a job that was never submitted is settled at once. */
export const settleIfNotSubmitted = sql`case when ${dubJobs.batchState} = 'submit' then 'settled' else ${dubJobs.batchState} end`;

/** Runs of the schedule can overlap: true if no other one has submitted the job since it was read. */
function unchanged(job: DubJob): SQL {
  return and(eq(dubJobs.batchState, job.batchState!), eq(dubJobs.batchStateAt, job.batchStateAt!))!;
}

function hasEnded(batchJob: BatchJob): boolean {
  return batchJob.status === "SUCCEEDED" || batchJob.status === "FAILED";
}

function preference(batchJob: BatchJob): number {
  if (batchJob.status === "SUCCEEDED") return 0;
  return batchJob.status === "FAILED" ? 2 : 1;
}

function progressValues(job: DubJob, progress: z.infer<typeof progressSchema>): Partial<DubJob> {
  const done = new Set(progress.completedStages);
  const current = progress.stage && !done.has(progress.stage) ? (progress.percentComplete ?? 0) / 100 : 0;
  return {
    // 100 % is only for a dub that has been verified and uploaded
    progressPercent: Math.min(99, Math.floor(((done.size + current) / PIPELINE_STAGES) * 100)),
    currentStage: progress.stage ?? null,
    releaseId: progress.release?.releaseId ?? job.releaseId,
  };
}

function age(since: Date | null): number {
  return Date.now() - (since?.getTime() ?? 0);
}

function latestTaskId(batchJob: BatchJob): string | null {
  // While an attempt runs, its task is in ecsProperties, and `attempts` has only the finished ones
  const finished = hasEnded(batchJob);
  const current = batchJob.ecsProperties?.taskProperties?.[0]?.taskArn;
  const last = batchJob.attempts?.at(-1)?.taskProperties?.[0]?.taskArn;
  const arn = finished ? (last ?? current) : current;
  return /\/([a-f0-9]{32})$/.exec(arn ?? "")?.[1] ?? null;
}

function lastExitCode(batchJob: BatchJob): number | undefined {
  return batchJob.attempts?.at(-1)?.taskProperties?.[0]?.containers?.[0]?.exitCode;
}

/** What the user can do about it. The exit codes are the worker's (trackdub-cloud, scripts/docker/README.md). */
function failureMessage(batchJob: BatchJob): string {
  switch (lastExitCode(batchJob)) {
    case 65:
      return "The file can't be dubbed. It must be a readable media file with an audio track.";
    case 67:
      return "No valid dub was produced. Check that the file contains speech.";
  }
  // AWS doesn't document the text
  if (/\btimeout\b|duration exceeded/i.test(batchJob.statusReason ?? "")) return "Dubbing took too long and was stopped.";
  if (!batchJob.attempts?.length) return "There was no capacity to run the job. Please try again later.";
  return "Dubbing failed. Please try again.";
}

function logFailure(message: string, jobId: string | null, err: unknown): void {
  logger.error(message, { jobId, message: err instanceof Error ? err.message : String(err) });
}
