import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { createAuth } from "@/auth";
import { provisionUser } from "@/auth/provision";
import { loadConfig, loadDubConfig, __resetConfigCache } from "@/config/env";
import { createDb } from "@/db/client";
import { dubJobs } from "@/db/schema";
import { DubPipeline } from "@/lib/dub-pipeline";
import { UPLOAD_PART_BYTES } from "@/lib/dubs";
import type { Bindings } from "@/types/env";
import { DUB_SETTINGS, FakeAws, ROLE_ID } from "./fake-aws";

declare const __TEST_MIGRATIONS__: { queries: string[] }[];

const bindings: Bindings = { ...(env as unknown as Bindings), ...DUB_SETTINGS };
const db = createDb(bindings.DB);
const MINUTE = 60_000;

interface JobDto {
  id: string;
  status: string;
  progressPercent: number;
  currentStage: string | null;
  errorMessage: string | null;
  outputMediaPath: string | null;
  hasSubtitles: boolean;
  durationSeconds: number | null;
}

let aws: FakeAws;
let owner: { id: string; cookie: string };
let other: { id: string; cookie: string };

async function createUser(name: string): Promise<{ id: string; cookie: string }> {
  const email = `${name}@example.com`;
  const password = "correct-horse-battery-staple";
  await provisionUser(createAuth(bindings), { email, name, tempPassword: password });
  const res = await app.request(
    "/api/auth/sign-in/email",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) },
    bindings,
  );
  const cookie = /(better-auth\.session_token=[^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  return { id: ((await res.json()) as { user: { id: string } }).user.id, cookie };
}

beforeAll(async () => {
  owner = await createUser("pipeline-owner");
  other = await createUser("pipeline-other");
});

beforeEach(async () => {
  aws = FakeAws.install();
  await db.delete(dubJobs);
});

function call(method: string, path: string, body?: unknown, user = owner, settings: Bindings = bindings) {
  return app.request(
    path,
    {
      method,
      headers: { Cookie: user.cookie, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    settings,
  );
}

function newInput(name = "My clip (1).mp4", user = owner): string {
  const key = `uploads/${user.id}/${crypto.randomUUID()}/${name}`;
  aws.put(key, "media");
  return key;
}

function create(inputMediaPath: string, values: Record<string, unknown> = {}) {
  return call("POST", "/api/dubs/", {
    projectName: "Demo",
    sourceLanguage: "en",
    targetLanguage: "es",
    inputMediaPath,
    ...values,
  });
}

async function createJob(): Promise<JobDto> {
  const res = await create(newInput());
  expect(res.status).toBe(201);
  return (await res.json()) as JobDto;
}

async function getJob(id: string): Promise<JobDto> {
  const res = await call("GET", `/api/dubs/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as JobDto;
}

async function row(id: string) {
  return (await db.select().from(dubJobs).where(eq(dubJobs.id, id)))[0]!;
}

/** Makes the job look as if its last change was this long ago. */
async function elapse(id: string, ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  await db.update(dubJobs).set({ batchStateAt: then, updatedAt: then, createdAt: then }).where(eq(dubJobs.id, id));
}

const reconcile = () => app.scheduled({} as ScheduledController, bindings);

function event(batchJobId: string, secret = DUB_SETTINGS.BATCH_CALLBACK_SECRET, settings: Bindings = bindings) {
  return app.request(
    "/api/internal/batch-events",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-trackdub-callback-secret": secret },
      body: JSON.stringify({ eventId: crypto.randomUUID(), batchJobId }),
    },
    settings,
  );
}

describe("submission", () => {
  it("submits one Batch job with the parameters the worker expects", async () => {
    const input = newInput();
    const job = (await (await create(input)).json()) as JobDto;
    const batchJob = aws.onlyJob();

    expect(batchJob.jobName).toBe(`dub-${job.id}`);
    expect(batchJob.request.jobDefinition).toBe("test-definition");
    expect(batchJob.request.tags).toEqual({ Project: "test-project" });
    expect(batchJob.request.parameters).toEqual({
      INPUT_MEDIA_FILENAME: "source.mp4",
      SOURCE_LANG: "en",
      TARGET_LANG: "es",
      PRESET: "preset-es",
      SUBTITLE_FMT: "srt",
    });
    const [container] = batchJob.request.ecsPropertiesOverride.taskProperties[0]!.containers;
    expect(container!.name).toBe("trackdub");
    const environment = Object.fromEntries(container!.environment.map(({ name, value }) => [name, value]));
    expect(environment.JOB_ID).toBe(job.id);
    // The worker's own check (trackdub-cloud, scripts/docker/run-job-s3.sh)
    expect(environment.INPUT_URL).toMatch(/^https:\/\/[a-z0-9.-]+\.amazonaws\.com\/[A-Za-z0-9._~%/=&?:@+,;-]+$/);
    const url = new URL(environment.INPUT_URL!);
    expect(decodeURIComponent(url.pathname)).toBe(`/${input}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("259200");

    expect(await row(job.id)).toMatchObject({
      userId: owner.id,
      status: "Queued",
      batchState: "submitted",
      batchJobId: batchJob.jobId,
    });
  });

  it("returns the active job when the same one is created again, also at the same time", async () => {
    const input = newInput();
    const responses = await Promise.all([create(input), create(input), create(input)]);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 200, 201]);
    const ids = await Promise.all(responses.map(async (res) => ((await res.json()) as JobDto).id));
    expect(new Set(ids).size).toBe(1);
    expect(aws.jobs.size).toBe(1);

    expect((await create(input, { targetLanguage: "fr" })).status).toBe(201);
    await call("DELETE", `/api/dubs/${ids[0]}`);
    expect((await create(input)).status).toBe(201); // the first one has ended
    expect(aws.jobs.size).toBe(3);
  });

  it("finds the Batch job again when the answer to its submission was lost", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    expect(await row(job.id)).toMatchObject({ status: "Queued", batchState: "submitting", batchJobId: null });

    await reconcile(); // too early
    expect(aws.count("listjobs")).toBe(0);

    await elapse(job.id, 3 * MINUTE);
    await reconcile();
    expect(await row(job.id)).toMatchObject({ batchState: "submitted", batchJobId: aws.onlyJob().jobId });
    expect(aws.count("submitjob")).toBe(1);
  });

  it("submits again only after Batch has not known the job for a while", async () => {
    aws.fail("submitjob", "network");
    const job = await createJob();
    await elapse(job.id, 3 * MINUTE);
    await reconcile();
    expect(aws.jobs.size).toBe(0);

    await elapse(job.id, 11 * MINUTE);
    await reconcile();
    expect(await row(job.id)).toMatchObject({ batchState: "submitted", batchJobId: aws.onlyJob().jobId });
  });

  it("does not submit again while the lookup fails", async () => {
    aws.fail("submitjob", { status: 500, code: "ServerException" });
    const job = await createJob();
    await elapse(job.id, 11 * MINUTE);
    aws.fail("listjobs", { status: 500, code: "ServerException" });
    await reconcile();
    expect(aws.count("submitjob")).toBe(1);
    expect((await row(job.id)).batchState).toBe("submitting");
  });

  it("learns the Batch job from its first event when the answer was lost", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    aws.start(aws.onlyJob());
    expect((await event(aws.onlyJob().jobId)).status).toBe(200);
    expect(await row(job.id)).toMatchObject({ status: "Running", batchJobId: aws.onlyJob().jobId });
  });

  it("keeps an earlier submission that turns up while another one is rejected", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    const first = aws.onlyJob();
    aws.jobs.clear(); // not listed yet
    await elapse(job.id, 11 * MINUTE);
    aws.fail("submitjob", { status: 400, code: "ClientException" });
    aws.before("submitjob", async () => {
      aws.jobs.set(first.jobId, first);
      aws.start(first);
      await event(first.jobId);
    });
    await reconcile();
    expect(aws.count("submitjob")).toBe(2);
    expect(await row(job.id)).toMatchObject({ status: "Running", batchState: "submitted", batchJobId: first.jobId });
  });

  it("stops the second Batch job if one was submitted twice after all", async () => {
    const job = await createJob();
    const first = aws.onlyJob();
    const second = { ...first, jobId: crypto.randomUUID() };
    aws.jobs.set(second.jobId, second);
    aws.start(second);
    expect((await event(second.jobId)).status).toBe(200);
    expect(second.terminated).toMatch(/^Cancelled by user/);
    expect(first.terminated).toBeUndefined();
    expect(await row(job.id)).toMatchObject({ status: "Queued", batchJobId: first.jobId });
  });

  it.each([
    [["SUCCEEDED", "FAILED"], "schedule"],
    [["FAILED", "SUCCEEDED"], "schedule"],
    [["SUCCEEDED", "FAILED"], "event"],
    [["FAILED", "SUCCEEDED"], "event"],
  ])("keeps the dub if it was submitted twice: %j, seen by the %s", async (order, by) => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    const first = aws.onlyJob();
    const second = { ...first, jobId: crypto.randomUUID() };
    aws.jobs.set(second.jobId, second);
    [first, second].forEach((batchJob, i) => {
      const prefix = aws.start(batchJob, i + 1);
      const succeeded = order[i] === "SUCCEEDED";
      if (succeeded) aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id));
      aws.end(batchJob, succeeded ? 0 : 1);
    });
    if (by === "event") {
      expect((await event((order[0] === "FAILED" ? first : second).jobId)).status).toBe(200);
    } else {
      await elapse(job.id, 3 * MINUTE);
      await reconcile();
    }
    expect(await row(job.id)).toMatchObject({ status: "Completed", batchState: "settled" });
  });

  it("takes the dub of the other Batch job if the recorded one fails later", async () => {
    const job = await createJob();
    const recorded = aws.onlyJob();
    aws.start(recorded);
    await event(recorded.jobId);
    const other = { ...recorded, jobId: crypto.randomUUID() };
    aws.jobs.set(other.jobId, other);
    aws.put(`${aws.start(other, 2)}/output/complete.json`, aws.completion(other, job.id));
    aws.end(other, 0);
    await event(other.jobId);
    expect(await row(job.id)).toMatchObject({ status: "Running", batchJobId: recorded.jobId });

    aws.end(recorded, 1);
    await event(recorded.jobId);
    expect(await row(job.id)).toMatchObject({ status: "Completed", batchState: "settled", batchJobId: other.jobId });
  });

  it("goes on with the other Batch job if the recorded one fails before it", async () => {
    const job = await createJob();
    const recorded = aws.onlyJob();
    aws.start(recorded);
    await event(recorded.jobId);
    const other = { ...recorded, jobId: crypto.randomUUID() };
    aws.jobs.set(other.jobId, other);
    const task = aws.start(other, 2);
    aws.end(recorded, 1);
    await event(recorded.jobId);
    expect(await row(job.id)).toMatchObject({ status: "Running", batchJobId: other.jobId });

    aws.put(`${task}/output/complete.json`, aws.completion(other, job.id));
    aws.end(other, 0);
    await event(other.jobId);
    expect(await row(job.id)).toMatchObject({ status: "Completed", batchJobId: other.jobId });
  });

  it.each(["valid", "invalid"])("ignores the %s result of a Batch job that was replaced meanwhile", async (result) => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    await event(batchJob.jobId);
    aws.put(`${prefix}/output/complete.json`, result === "valid" ? aws.completion(batchJob, job.id) : "{}");
    aws.end(batchJob, 0);
    const other = crypto.randomUUID();
    aws.before("s3:GET", async () => {
      await db.update(dubJobs).set({ batchJobId: other }).where(eq(dubJobs.id, job.id));
    });
    await event(batchJob.jobId);
    expect(await row(job.id)).toMatchObject({ status: "Running", batchJobId: other, outputMediaPath: null });
  });

  it("goes on with a running duplicate if its event arrives before the failure of the recorded one", async () => {
    const job = await createJob();
    const recorded = aws.onlyJob();
    const other = { ...recorded, jobId: crypto.randomUUID() };
    aws.jobs.set(other.jobId, other);
    aws.start(recorded);
    aws.end(recorded, 1);
    const prefix = aws.start(other, 2);
    expect((await event(other.jobId)).status).toBe(200);
    expect(other.terminated).toBeUndefined();
    expect(await row(job.id)).toMatchObject({ status: "Running", batchJobId: other.jobId });
    expect((await event(recorded.jobId)).status).toBe(200); // late
    expect((await getJob(job.id)).status).toBe("Running");
    aws.put(`${prefix}/output/complete.json`, aws.completion(other, job.id));
    aws.end(other, 0);
    await event(other.jobId);
    expect((await getJob(job.id)).status).toBe("Completed");
  });

  it("stops a running duplicate of a cancelled job, also if the recorded one has failed", async () => {
    const job = await createJob();
    const recorded = aws.onlyJob();
    const other = { ...recorded, jobId: crypto.randomUUID() };
    aws.jobs.set(other.jobId, other);
    expect((await call("DELETE", `/api/dubs/${job.id}`)).status).toBeLessThan(300);
    aws.start(recorded);
    aws.end(recorded, 143);
    aws.start(other, 2);
    await event(other.jobId);
    expect(other.terminated).toMatch(/^Cancelled by user/);
    expect((await row(job.id)).status).toBe("Cancelled");
  });

  it("does not record a failure after another Batch job has taken over", async () => {
    const job = await createJob();
    const recorded = aws.onlyJob();
    aws.start(recorded);
    await event(recorded.jobId);
    aws.end(recorded, 1);
    const other = { ...recorded, jobId: crypto.randomUUID() };
    let failureRecorded = () => {};
    let second: Promise<unknown> | undefined;
    // While the first event reads the progress, a second one finds the dub, and is still reading it afterwards
    aws.before("s3:GET", async () => {
      aws.jobs.set(other.jobId, other);
      aws.put(`${aws.start(other, 2)}/output/complete.json`, aws.completion(other, job.id));
      aws.end(other, 0);
      await new Promise<void>((reading) => {
        aws.before("s3:GET", () => {
          reading();
          return new Promise((resolve) => (failureRecorded = resolve));
        });
        second = Promise.resolve(event(recorded.jobId));
      });
    });
    await event(recorded.jobId);
    failureRecorded();
    await second;
    expect(await row(job.id)).toMatchObject({ status: "Completed", batchJobId: other.jobId });
  });

  it.each([
    { status: 408, code: "unknown" },
    { status: 400, code: "RequestTimeout" },
  ])("looks for the Batch job after a timeout: %j", async (failure) => {
    aws.fail("submitjob", failure);
    const job = await createJob();
    expect(await row(job.id)).toMatchObject({ status: "Queued", batchState: "submitting" });
  });

  it("does not return a job from before the integration", async () => {
    const input = newInput();
    const old = { userId: owner.id, projectName: "Old", sourceLanguage: "en", targetLanguage: "es", inputMediaPath: input };
    const then = new Date(0);
    await db.insert(dubJobs).values({ ...old, id: "old", createdAt: then, updatedAt: then });
    const created = (await (await create(input)).json()) as JobDto;
    const repeated = await create(input);
    expect(repeated.status).toBe(200);
    expect(((await repeated.json()) as JobDto).id).toBe(created.id);
  });

  it("retries later when Batch throttles, and fails when it rejects the job", async () => {
    aws.fail("submitjob", { status: 400, code: "TooManyRequestsException" });
    const throttled = await createJob();
    expect(await row(throttled.id)).toMatchObject({ status: "Queued", batchState: "submit" });
    await reconcile();
    expect(await row(throttled.id)).toMatchObject({ batchState: "submitted" });

    aws.fail("submitjob", { status: 400, code: "ClientException" });
    const rejected = await createJob();
    expect(rejected.status).toBe("Failed");
    expect(rejected.errorMessage).toMatch(/could not be started/);
    expect((await row(rejected.id)).batchState).toBe("settled");
  });

  it("gives up on a job that can't be submitted for an hour", async () => {
    aws.fail("submitjob", { status: 403, code: "AccessDeniedException" });
    const job = await createJob();
    await elapse(job.id, 61 * MINUTE);
    await reconcile();
    expect(await row(job.id)).toMatchObject({ status: "Failed", batchState: "settled" });
    expect(aws.count("submitjob")).toBe(1);
  });

  it("gives up when the outcome of every submission stays unknown for an hour", async () => {
    aws.fail("submitjob", "network");
    const job = await createJob();
    await elapse(job.id, 61 * MINUTE);
    aws.fail("listjobs", { status: 500, code: "ServerException" });
    await reconcile(); // it may still be running
    expect(await row(job.id)).toMatchObject({ status: "Queued", batchState: "submitting" });

    await reconcile();
    expect(await row(job.id)).toMatchObject({ status: "Failed", batchState: "settled" });
    expect(aws.count("submitjob")).toBe(1);
  });

  it.each([11, 61])("leaves a job to an overlapping run that has just submitted it (after %i minutes)", async (minutes) => {
    aws.fail("submitjob", "network");
    const job = await createJob();
    await elapse(job.id, minutes * MINUTE);
    aws.before("listjobs", async () => {
      await db.update(dubJobs).set({ batchStateAt: new Date() }).where(eq(dubJobs.id, job.id));
    });
    await reconcile();
    expect(await row(job.id)).toMatchObject({ status: "Queued", batchState: "submitting" });
    expect(aws.count("submitjob")).toBe(1);
  });

  it("rejects target languages without a preset", async () => {
    const res = await create(newInput(), { targetLanguage: "ja" });
    expect(res.status).toBe(400);
    expect(aws.jobs.size).toBe(0);
  });

  it("reports problems of the storage as such, not as a missing file", async () => {
    const input = newInput();
    const failures = [
      { status: 503, code: "SlowDown" },
      { status: 403, code: "InvalidAccessKeyId" },
      { status: 404, code: "NoSuchBucket" },
    ];
    aws.fail("s3:GET", ...failures);
    for (const { code } of failures) {
      const res = await create(input);
      expect(res.status).toBe(503);
      expect(await res.text()).not.toMatch(new RegExp(`amazonaws|${code}`));
    }
    expect(await db.select().from(dubJobs)).toEqual([]);
  });
});

describe("progress and completion", () => {
  it("follows a job from start to finish", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    await event(batchJob.jobId);
    expect(await getJob(job.id)).toMatchObject({ status: "Running", progressPercent: 0 });

    aws.progress(prefix, job.id, {
      stage: "tts",
      percentComplete: 50,
      completedStages: ["separation", "vad", "asr", "translation"],
      release: { releaseId: "1.2.3" },
    });
    await elapse(job.id, -MINUTE); // however slow this test is
    expect((await getJob(job.id)).currentStage).toBeNull(); // read a moment ago
    await elapse(job.id, 6_000);
    expect(await getJob(job.id)).toMatchObject({ status: "Running", progressPercent: 50, currentStage: "tts" });
    expect((await row(job.id)).releaseId).toBe("1.2.3");

    aws.put(`${prefix}/output/dub.mp4`, "dub");
    aws.put(`${prefix}/output/dub.srt`, "srt");
    aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 0);
    await event(batchJob.jobId);
    expect(await getJob(job.id)).toMatchObject({
      status: "Completed",
      progressPercent: 100,
      currentStage: null,
      errorMessage: null,
      outputMediaPath: `${prefix}/output/dub.mp4`,
      hasSubtitles: true,
      durationSeconds: 62,
    });
    expect(await row(job.id)).toMatchObject({ batchState: "settled", releaseId: "1.2.3" });

    const video = await call("GET", `/api/dubs/${job.id}/download`);
    expect(await video.text()).toBe("dub");
    expect(video.headers.get("content-length")).toBe("3");
    const subtitles = await call("GET", `/api/dubs/${job.id}/download?file=subtitles`);
    expect(await subtitles.text()).toBe("srt");
    expect(subtitles.headers.get("content-disposition")).toBe('attachment; filename="Demo.srt"');
  });

  it("ignores the progress of another job, and survives unreadable progress", async () => {
    const job = await createJob();
    const prefix = aws.start(aws.onlyJob());
    await event(aws.onlyJob().jobId);
    for (const write of [
      () => aws.progress(prefix, "another-job", { stage: "tts", percentComplete: 90, completedStages: [] }),
      () => aws.put(`${prefix}/progress.json`, "{"),
      () => aws.fail("s3:GET", { status: 500, code: "InternalError" }),
    ]) {
      write();
      await elapse(job.id, 6_000);
      expect(await getJob(job.id)).toMatchObject({ status: "Running", progressPercent: 0, currentStage: null });
    }
  });

  it.each([
    ["names another job", { jobId: "another-job" }],
    ["names another Batch job", { batchJobId: "another-job" }],
    ["does not report success", { status: "failed" }],
    ["has no video", { artifacts: [{ path: "dub.srt", kind: "subtitle" }] }],
    ["leads outside the job's prefix", { artifacts: [{ path: "../../other/output/dub.mp4", kind: "video" }] }],
  ])("fails a job whose complete.json %s", async (_, values) => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id, values));
    aws.end(batchJob, 0);
    await event(batchJob.jobId);
    expect(await getJob(job.id)).toMatchObject({ status: "Failed", outputMediaPath: null });
    expect((await call("GET", `/api/dubs/${job.id}/download`)).status).toBe(409);
  });

  it("asks S3 for missing progress no more often than for progress", async () => {
    const job = await createJob();
    aws.start(aws.onlyJob());
    await reconcile();
    await elapse(job.id, MINUTE);
    const before = aws.count("s3:GET");
    vi.setSystemTime(new Date()); // the time stands still, however slow the test is
    try {
      for (let i = 0; i < 3; i++) await getJob(job.id);
    } finally {
      vi.useRealTimers();
    }
    expect(aws.count("s3:GET")).toBe(before + 1);
  });

  it("never completes a job without complete.json, whatever Batch says", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    await event(batchJob.jobId);
    aws.put(`${prefix}/output/dub.mp4`, "partial");
    aws.end(batchJob, 0);
    await event(batchJob.jobId);
    expect((await getJob(job.id)).status).toBe("Running"); // could be a missing permission

    batchJob.stoppedAt = Date.now() - 61 * MINUTE;
    await reconcile();
    expect(await getJob(job.id)).toMatchObject({ status: "Failed", outputMediaPath: null });
  });

  it("uses only the results of the last attempt", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const first = aws.start(batchJob, 1);
    await event(batchJob.jobId);
    aws.put(`${first}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 74);

    batchJob.status = "RUNNABLE"; // Batch retries it
    await reconcile();
    expect((await getJob(job.id)).status).toBe("Queued");

    const second = aws.start(batchJob, 2);
    await event(batchJob.jobId);
    expect((await row(job.id)).batchTaskId).toBe(second.split(":")[1]);
    aws.put(`${second}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 0);
    await event(batchJob.jobId);
    expect((await getJob(job.id)).outputMediaPath).toBe(`${second}/output/dub.mp4`);
  });

  it.each([
    [65, undefined, /audio track/],
    [67, undefined, /contains speech/],
    [1, undefined, /^Dubbing failed/],
    [143, "Job attempt duration exceeded timeout", /too long/],
    [143, "Job attempt duration exceeded", /too long/],
  ])("explains exit code %i without internal details", async (exitCode, reason, message) => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    aws.progress(prefix, job.id, { release: { releaseId: "1.2.3" } });
    aws.end(batchJob, exitCode, reason);
    await event(batchJob.jobId);
    const failed = await getJob(job.id);
    expect(failed.status).toBe("Failed");
    expect(failed.errorMessage).toMatch(message);
    expect((await row(job.id)).releaseId).toBe("1.2.3");
  });

  it("explains that a job got no capacity", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    batchJob.status = "FAILED";
    batchJob.statusReason = "MISCONFIGURATION:JOB_RESOURCE_REQUIREMENT";
    await reconcile();
    expect((await getJob(job.id)).errorMessage).toMatch(/no capacity/);
  });
});

describe("events", () => {
  it("needs the secret", async () => {
    const job = await createJob();
    const { jobId } = aws.onlyJob();
    aws.start(aws.onlyJob());
    expect((await event(jobId, "wrong")).status).toBe(401);
    expect((await event(jobId, "")).status).toBe(401);
    expect((await getJob(job.id)).status).toBe("Queued");
    expect(aws.count("describejobs")).toBe(0);
  });

  it("rejects malformed events", async () => {
    expect((await event("not-a-job-id")).status).toBe(400);
  });

  it("gives the same result for repeated, reordered and late events", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 0);
    await event(batchJob.jobId); // SUCCEEDED arrives before RUNNING
    const completed = await row(job.id);
    expect(completed.status).toBe("Completed");

    batchJob.status = "RUNNING"; // an outdated answer from Batch
    await event(batchJob.jobId);
    batchJob.status = "FAILED";
    await event(batchJob.jobId);
    expect(await row(job.id)).toEqual(completed);
  });

  it("accepts events for unknown and foreign jobs, and changes nothing", async () => {
    expect(await (await event(crypto.randomUUID())).json()).toEqual({ known: false });
    const job = await createJob();
    const batchJob = aws.onlyJob();
    await db.update(dubJobs).set({ batchJobId: null, batchState: "submitting" }).where(eq(dubJobs.id, job.id));
    batchJob.jobQueue = "arn:aws:batch:us-east-1:123456789012:job-queue/poc";
    aws.start(batchJob);
    expect(await (await event(batchJob.jobId)).json()).toEqual({ known: false });
    expect((await getJob(job.id)).status).toBe("Queued");
  });

  it("asks EventBridge to try again after a temporary problem", async () => {
    await createJob();
    const { jobId } = aws.onlyJob();
    aws.fail("describejobs", { status: 500, code: "ServerException" });
    expect((await event(jobId)).status).toBe(503);
    expect((await event(jobId, undefined, { ...bindings, AWS_REGION: undefined })).status).toBe(503);
  });

  it("still works when new jobs are no longer accepted", async () => {
    const job = await createJob();
    aws.start(aws.onlyJob());
    await event(aws.onlyJob().jobId, undefined, { ...bindings, DUB_PROCESSOR_ENABLED: undefined });
    expect((await getJob(job.id)).status).toBe("Running");
  });
});

describe("schedule", () => {
  it("follows its jobs to the end after new ones go to another queue", async () => {
    const job = await createJob();
    aws.onlyJob().jobQueue = "arn:aws:batch:us-east-1:123456789012:job-queue/previous";
    aws.start(aws.onlyJob());
    await reconcile();
    expect((await getJob(job.id)).status).toBe("Running");
  });

  it("is not needed for jobs from before the integration: the migration has ended them", async () => {
    const statement = __TEST_MIGRATIONS__.flatMap((migration) => migration.queries).find((sql) => /^UPDATE/m.test(sql))!;
    const [old, cancelled, current] = [await createJob(), await createJob(), await createJob()];
    await db.update(dubJobs).set({ batchState: null }).where(eq(dubJobs.id, old.id));
    await db.update(dubJobs).set({ batchState: null, status: "Cancelled" }).where(eq(dubJobs.id, cancelled.id));
    await bindings.DB.prepare(statement).run();
    expect(await getJob(old.id)).toMatchObject({ status: "Failed", errorMessage: expect.stringMatching(/upload/) });
    expect((await row(old.id)).completedAt!.getTime()).toBeGreaterThan(Date.now() - MINUTE);
    expect((await getJob(cancelled.id)).status).toBe("Cancelled");
    expect((await getJob(current.id)).status).toBe("Queued");
  });

  it("catches up on missed events", async () => {
    const [done, running] = [await createJob(), await createJob()];
    const find = (id: string) => [...aws.jobs.values()].find((job) => job.jobName === `dub-${id}`)!;
    const prefix = aws.start(find(done.id));
    aws.put(`${prefix}/output/complete.json`, aws.completion(find(done.id), done.id));
    aws.end(find(done.id), 0);
    aws.start(find(running.id), 2);
    await reconcile();
    expect((await getJob(done.id)).status).toBe("Completed");
    expect((await getJob(running.id)).status).toBe("Running");
    expect(aws.count("describejobs")).toBe(1);
  });

  it("fails a job that Batch has forgotten, but not right away", async () => {
    const job = await createJob();
    aws.jobs.clear();
    await reconcile();
    expect((await getJob(job.id)).status).toBe("Queued");
    await elapse(job.id, 25 * 60 * MINUTE);
    await reconcile();
    expect(await row(job.id)).toMatchObject({ status: "Failed", batchState: "settled" });
  });

  it("does nothing without settings, and leaves jobs from before the integration alone", async () => {
    await app.scheduled({} as ScheduledController, { ...bindings, AWS_REGION: undefined });
    const job = await createJob();
    await db.update(dubJobs).set({ batchState: null, batchJobId: null }).where(eq(dubJobs.id, job.id));
    aws.calls.length = 0;
    await reconcile();
    expect(aws.calls).toEqual([]);
  });
});

describe("cancellation", () => {
  it("stops the Batch job", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    await event(batchJob.jobId);
    expect(((await (await call("DELETE", `/api/dubs/${job.id}`)).json()) as JobDto).status).toBe("Cancelled");
    expect(batchJob.terminated).toMatch(/^Cancelled by user/);

    // The job finished before it could be stopped
    aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 0);
    await event(batchJob.jobId);
    expect(await getJob(job.id)).toMatchObject({ status: "Cancelled", outputMediaPath: null });
  });

  it("wins against a result that is being applied at the same time", async () => {
    const job = await createJob();
    const batchJob = aws.onlyJob();
    const prefix = aws.start(batchJob);
    aws.put(`${prefix}/output/complete.json`, aws.completion(batchJob, job.id));
    aws.end(batchJob, 0);
    aws.before("s3:GET", async () => {
      expect((await call("DELETE", `/api/dubs/${job.id}`)).status).toBe(200);
    });
    await event(batchJob.jobId);
    expect(await getJob(job.id)).toMatchObject({ status: "Cancelled", outputMediaPath: null });
  });

  it("tries again when the Batch job could not be stopped", async () => {
    const job = await createJob();
    aws.start(aws.onlyJob());
    aws.fail("terminatejob", "network");
    expect((await call("DELETE", `/api/dubs/${job.id}`)).status).toBe(200);
    expect(aws.onlyJob().terminated).toBeUndefined();
    await reconcile();
    expect(aws.onlyJob().terminated).toMatch(/^Cancelled by user/);
    expect((await row(job.id)).batchState).toBe("settled");
  });

  it("stops a job whose submission was still unclear", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    await call("DELETE", `/api/dubs/${job.id}`);
    expect(aws.onlyJob().terminated).toBeUndefined();
    await elapse(job.id, 3 * MINUTE);
    await reconcile();
    expect(aws.onlyJob().terminated).toMatch(/^Cancelled by user/);
    expect(await row(job.id)).toMatchObject({ status: "Cancelled", batchState: "settled" });
  });

  it("tries again when the second Batch job of a cancelled job could not be stopped", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    const first = aws.onlyJob();
    aws.start(first);
    const second = { ...first, jobId: crypto.randomUUID() };
    aws.jobs.set(second.jobId, second);
    await call("DELETE", `/api/dubs/${job.id}`);
    await elapse(job.id, 3 * MINUTE);
    // Whatever the order: only one of them can be stopped now
    aws.before("terminatejob", async () => {
      aws.before("terminatejob", async () => aws.fail("terminatejob", "network", "network", "network"));
    });
    await reconcile();
    expect([first, second].filter((batchJob) => batchJob.terminated)).toHaveLength(1);
    for (const batchJob of [first, second]) if (batchJob.terminated) aws.end(batchJob, 143);
    aws.fail("terminatejob");
    await reconcile();
    expect(first.terminated).toMatch(/^Cancelled by user/);
    expect(second.terminated).toMatch(/^Cancelled by user/);
    expect((await row(job.id)).batchState).toBe("settled");
  });

  it("keeps looking for an earlier submission if it was cancelled during the next one", async () => {
    aws.fail("submitjob", "lost");
    const job = await createJob();
    const first = aws.onlyJob();
    aws.jobs.clear(); // not listed yet
    await elapse(job.id, 11 * MINUTE);
    aws.fail("submitjob", { status: 429, code: "TooManyRequestsException" });
    aws.before("submitjob", async () => {
      await call("DELETE", `/api/dubs/${job.id}`);
    });
    await reconcile();
    expect(await row(job.id)).toMatchObject({ status: "Cancelled", batchState: "submitting" });

    aws.jobs.set(first.jobId, first);
    await elapse(job.id, 3 * MINUTE);
    await reconcile();
    expect(first.terminated).toMatch(/^Cancelled by user/);
  });

  it("never submits a job that was cancelled before", async () => {
    aws.fail("submitjob", { status: 429, code: "TooManyRequestsException" });
    const job = await createJob();
    await call("DELETE", `/api/dubs/${job.id}`);
    await reconcile();
    await DubPipeline.from(bindings)!.submit(job.id);
    expect(aws.jobs.size).toBe(0);
    expect((await row(job.id)).batchState).toBe("settled");
  });

  it("is only for the owner", async () => {
    const job = await createJob();
    expect((await call("DELETE", `/api/dubs/${job.id}`, undefined, other)).status).toBe(404);
    expect(aws.onlyJob().terminated).toBeUndefined();
  });
});

describe("direct uploads", () => {
  const fileSize = 2 * UPLOAD_PART_BYTES + 5;

  async function startUpload() {
    const res = await call("POST", "/api/dubs/uploads", { fileName: "Long film.mkv", fileSize });
    expect(res.status).toBe(201);
    return (await res.json()) as { filePath: string; uploadId: string; partSize: number; partCount: number };
  }

  it("signs parts of a fixed size and completes the upload, also twice", async () => {
    const { filePath, uploadId, partSize, partCount } = await startUpload();
    expect(filePath).toMatch(new RegExp(`^uploads/${owner.id}/[0-9a-f-]{36}/Long film.mkv$`));
    expect([partSize, partCount]).toEqual([UPLOAD_PART_BYTES, 3]);

    const signed = await call("POST", "/api/dubs/uploads/parts", { filePath, uploadId, fileSize, partNumbers: [1, 2, 3] });
    const { parts } = (await signed.json()) as { parts: { partNumber: number; size: number; url: string }[] };
    expect(parts.map(({ partNumber, size }) => [partNumber, size])).toEqual([
      [1, UPLOAD_PART_BYTES],
      [2, UPLOAD_PART_BYTES],
      [3, 5],
    ]);
    const url = new URL(parts[2]!.url);
    expect(url.searchParams.get("partNumber")).toBe("3");
    expect(url.searchParams.get("uploadId")).toBe(uploadId);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");

    const missing = { filePath, uploadId, parts: [{ partNumber: 1, etag: '"abc"' }] };
    expect((await call("POST", "/api/dubs/uploads/complete", missing)).status).toBe(400);

    const uploaded = parts.map(({ partNumber, url }) => ({ partNumber, etag: aws.putPart(url) }));
    const complete = { filePath, uploadId, parts: uploaded };
    for (let i = 0; i < 2; i++) {
      const res = await call("POST", "/api/dubs/uploads/complete", complete);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ filePath, fileName: "Long film.mkv" });
    }
    expect((await create(filePath)).status).toBe(201);
  });

  it("can be aborted", async () => {
    const { filePath, uploadId } = await startUpload();
    expect((await call("POST", "/api/dubs/uploads/abort", { filePath, uploadId })).status).toBe(200);
    expect(aws.uploads.size).toBe(0);
    const parts = [{ partNumber: 1, etag: "abc" }];
    expect((await call("POST", "/api/dubs/uploads/complete", { filePath, uploadId, parts })).status).toBe(400);
  });

  it("reports problems of the service as such, not as mistakes of the client", async () => {
    const { filePath, uploadId } = await startUpload();
    const denied = { status: 403, code: "AccessDenied" };
    aws.fail("s3:DELETE", denied);
    expect((await call("POST", "/api/dubs/uploads/abort", { filePath, uploadId })).status).toBe(503);
    expect(aws.uploads.size).toBe(1);

    const complete = { filePath, uploadId, parts: [{ partNumber: 1, etag: "abc" }] };
    // S3 can also answer 200, and then report the error
    const failures = [denied, { status: 200, code: "InternalError" }, { status: 200, code: "InvalidPart" }];
    aws.fail("s3:POST", ...failures, "cut off");
    for (const status of [503, 503, 400, 503]) {
      expect((await call("POST", "/api/dubs/uploads/complete", complete)).status).toBe(status);
    }
  });

  it("is only for the owner of the upload", async () => {
    const { filePath, uploadId } = await startUpload();
    const parts = [{ partNumber: 1, etag: "abc" }];
    for (const [action, body] of [
      ["parts", { filePath, uploadId, fileSize, partNumbers: [1] }],
      ["complete", { filePath, uploadId, parts }],
      ["abort", { filePath, uploadId }],
    ] as const) {
      expect((await call("POST", `/api/dubs/uploads/${action}`, body, other)).status).toBe(400);
    }
    expect(aws.uploads.size).toBe(1);
  });

  it.each([
    ["uploads", { fileName: "a.mp4", fileSize: 5 * 1024 ** 3 + 1 }, 400],
    ["uploads", { fileName: "a.mp4", fileSize: 0 }, 400],
    ["uploads", { fileName: "a.exe", fileSize: 1 }, 415],
    ["uploads/parts", { filePath: "x", uploadId: "a", fileSize, partNumbers: [81] }, 400],
    ["uploads/complete", { filePath: "x", uploadId: "a", parts: [{ partNumber: 1, etag: "</ETag>" }] }, 400],
    [
      "uploads/complete",
      { filePath: "x", uploadId: "a", parts: [{ partNumber: 2, etag: "a" }, { partNumber: 1, etag: "a" }] },
      400,
    ],
  ])("rejects invalid input: %s %j", async (path, body, status) => {
    expect((await call("POST", `/api/dubs/${path}`, body)).status).toBe(status);
    expect(aws.calls).toEqual([]);
  });

  it("rejects a part that the file doesn't have", async () => {
    const { filePath, uploadId } = await startUpload();
    const body = { filePath, uploadId, fileSize, partNumbers: [4] };
    expect((await call("POST", "/api/dubs/uploads/parts", body)).status).toBe(400);
  });

  it("needs a session and an enabled processor", async () => {
    const body = { fileName: "a.mp4", fileSize: 1 };
    expect((await call("POST", "/api/dubs/uploads", body, { id: "", cookie: "" })).status).toBe(401);
    const disabled = { ...bindings, DUB_PROCESSOR_ENABLED: "false" };
    expect((await call("POST", "/api/dubs/uploads", body, owner, disabled)).status).toBe(503);
  });
});

describe("download URLs", () => {
  it("are short-lived, and only for the owner of a completed job", async () => {
    const job = await createJob();
    const path = `/api/dubs/${job.id}/download-url`;
    expect((await call("GET", path)).status).toBe(409);

    const key = `tasks/${ROLE_ID}:${"a".repeat(32)}/output/dub.mp4`;
    const completed = { status: "Completed", outputMediaPath: key, projectName: "My Demo" };
    await db.update(dubJobs).set(completed).where(eq(dubJobs.id, job.id));
    expect((await call("GET", path)).status).toBe(404); // deleted by the bucket's lifecycle rule
    aws.put(key, "dub");
    expect((await call("GET", path, undefined, other)).status).toBe(404);
    expect((await call("GET", `${path}?file=subtitles`)).status).toBe(404);

    const res = await call("GET", path);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { url: signed } = (await res.json()) as { url: string };
    expect(signed).toContain("My%20Demo.mp4");
    const url = new URL(signed);
    expect(decodeURIComponent(url.pathname)).toBe(`/${key}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("response-content-type")).toBe("video/mp4");
    expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="My Demo.mp4"');
  });
});

describe("settings", () => {
  it("are incomplete until every one is valid", () => {
    expect(loadDubConfig(bindings)?.presets.get("es")).toBe("preset-es");
    for (const name of Object.keys(DUB_SETTINGS).filter((key) => key !== "DUB_PROCESSOR_ENABLED")) {
      expect(loadDubConfig({ ...bindings, [name]: undefined }), name).toBeNull();
    }
    // The placeholder that OpenTofu creates in EventBridge
    expect(loadDubConfig({ ...bindings, BATCH_CALLBACK_SECRET: "unset" })).toBeNull();
    expect(loadDubConfig({ ...bindings, DUB_PRESETS: "es=preset a" })).toBeNull();
  });

  it("must be complete when processing is enabled, and the error has no values", () => {
    const incomplete = { ...bindings, AWS_REGION: undefined, BATCH_CALLBACK_SECRET: "short-secret" };
    __resetConfigCache();
    expect(() => loadConfig(incomplete)).toThrow(/AWS_REGION.*BATCH_CALLBACK_SECRET/s);
    expect(() => loadConfig(incomplete)).not.toThrow(/short-secret/);
    expect(() => loadConfig({ ...incomplete, DUB_PROCESSOR_ENABLED: undefined })).not.toThrow();
    __resetConfigCache();
  });
});
