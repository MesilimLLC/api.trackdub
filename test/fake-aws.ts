import { vi } from "vitest";
import type { BatchJob } from "@/lib/aws";

const BUCKET = "test-media";
export const ROLE_ID = "AROATESTTESTTESTTEST1";

/** Not real credentials. */
export const DUB_SETTINGS = {
  DUB_PROCESSOR_ENABLED: "true",
  AWS_REGION: "us-east-1",
  AWS_BATCH_JOB_QUEUE: "test-queue",
  AWS_BATCH_JOB_DEFINITION: "test-definition",
  AWS_MEDIA_BUCKET: BUCKET,
  AWS_PROJECT_TAG: "test-project",
  AWS_JOB_ROLE_ID: ROLE_ID,
  DUB_PRESETS: "es=preset-es,fr=preset-fr,de=preset-de,it=preset-it",
  AWS_ACCESS_KEY_ID: "test-access-key-id",
  AWS_SECRET_ACCESS_KEY: "test-secret-access-key",
  BATCH_CALLBACK_SECRET: "test-callback-secret-with-32-characters",
};

interface SubmittedJob extends BatchJob {
  request: {
    jobDefinition: string;
    parameters: Record<string, string>;
    tags: Record<string, string>;
    ecsPropertiesOverride: {
      taskProperties: { containers: { name: string; environment: { name: string; value: string }[] }[] }[];
    };
  };
  terminated?: string;
}

/** `lost`: AWS does what was asked, but the answer doesn't arrive. `cut off`: its status does, but not its body. */
type Failure = "network" | "lost" | "cut off" | { status: number; code: string };

/** S3 and Batch in memory, behind the global `fetch`. */
export class FakeAws {
  readonly objects = new Map<string, { body: Uint8Array; type: string }>();
  readonly uploads = new Map<string, { key: string; parts: Map<number, string> }>();
  readonly jobs = new Map<string, SubmittedJob>();
  readonly calls: string[] = [];
  private readonly failures = new Map<string, Failure[]>();
  private readonly hooks = new Map<string, () => Promise<void>>();

  static install(): FakeAws {
    const fake = new FakeAws();
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => fake.handle(new Request(input, init)));
    return fake;
  }

  put(key: string, body: Uint8Array | string, type = "application/octet-stream"): void {
    this.objects.set(key, { body: typeof body === "string" ? new TextEncoder().encode(body) : body, type });
  }

  /** What a browser does with the pre-signed URL of a part. Returns the ETag. */
  putPart(url: string): string {
    const { pathname, searchParams } = new URL(url);
    const upload = this.uploads.get(searchParams.get("uploadId") ?? "");
    if (!searchParams.has("X-Amz-Signature") || upload?.key !== decodeURIComponent(pathname.slice(1))) {
      throw new Error("not the URL of a part");
    }
    const partNumber = Number(searchParams.get("partNumber"));
    const etag = `"etag-${partNumber}"`;
    upload.parts.set(partNumber, etag);
    return etag;
  }

  /** The next requests for this operation fail like this, one after the other. */
  fail(operation: string, ...failures: Failure[]): void {
    this.failures.set(operation, failures);
  }

  /** Runs once, while the next request for this operation is on its way. */
  before(operation: string, action: () => Promise<void>): void {
    this.hooks.set(operation, action);
  }

  count(operation: string): number {
    return this.calls.filter((call) => call === operation).length;
  }

  onlyJob(): SubmittedJob {
    if (this.jobs.size !== 1) throw new Error(`expected one Batch job, found ${this.jobs.size}`);
    return [...this.jobs.values()][0]!;
  }

  // --- What Batch and the worker do ---

  start(job: SubmittedJob, attempt = 1): string {
    const taskId = String(attempt).padStart(32, "a");
    job.status = "RUNNING";
    job.ecsProperties = { taskProperties: [{ taskArn: `arn:aws:ecs:us-east-1:123456789012:task/cluster/${taskId}` }] };
    return `tasks/${ROLE_ID}:${taskId}`;
  }

  end(job: SubmittedJob, exitCode: number, statusReason = "Essential container in task exited"): void {
    job.status = exitCode === 0 ? "SUCCEEDED" : "FAILED";
    job.statusReason = statusReason;
    job.stoppedAt = Date.now();
    job.attempts = [
      ...(job.attempts ?? []),
      { taskProperties: [{ ...job.ecsProperties!.taskProperties![0]!, containers: [{ exitCode }] }] },
    ];
  }

  progress(prefix: string, dubId: string, values: Record<string, unknown>): void {
    this.put(`${prefix}/progress.json`, JSON.stringify({ schemaVersion: 1, jobId: dubId, ...values }));
  }

  completion(job: SubmittedJob, dubId: string, values: Record<string, unknown> = {}): string {
    return JSON.stringify({
      schemaVersion: 1,
      status: "succeeded",
      jobId: dubId,
      batchJobId: job.jobId,
      release: { releaseId: "1.2.3" },
      artifacts: [
        { path: "dub.mp4", kind: "video", sizeBytes: 3, sha256: "0" },
        { path: "dub.srt", kind: "subtitle", sizeBytes: 3, sha256: "0" },
      ],
      output: { container: 61.6, video: 61.5, audio: 61.6 },
      ...values,
    });
  }

  // --- HTTP ---

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) {
      throw new Error(`unsigned request to ${url.host}`);
    }
    const isBatch = url.host === "batch.us-east-1.amazonaws.com";
    if (!isBatch && url.host !== `${BUCKET}.s3.us-east-1.amazonaws.com`) throw new Error(`unexpected ${url.host}`);

    const operation = isBatch ? url.pathname.slice("/v1/".length) : `s3:${request.method}`;
    this.calls.push(operation);
    const hook = this.hooks.get(operation);
    this.hooks.delete(operation);
    await hook?.();
    const failure = this.failures.get(operation)?.shift();
    if (failure === "network") throw new TypeError("connection reset");
    if (typeof failure === "object") {
      return isBatch
        ? Response.json({}, { status: failure.status, headers: { "x-amzn-errortype": `${failure.code}:http://x/` } })
        : new Response(`<Error><Code>${failure.code}</Code></Error>`, { status: failure.status });
    }
    const response = await (isBatch ? this.batch(operation, await request.json()) : this.s3(url, request));
    if (failure === "cut off") {
      return new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError("connection reset")) }));
    }
    if (failure === "lost") throw new TypeError("connection reset");
    return response;
  }

  private batch(operation: string, body: any): Response {
    switch (operation) {
      case "submitjob": {
        const jobId = crypto.randomUUID();
        this.jobs.set(jobId, {
          jobId,
          jobName: body.jobName,
          jobQueue: `arn:aws:batch:us-east-1:123456789012:job-queue/${body.jobQueue}`,
          status: "SUBMITTED",
          request: body,
        });
        return Response.json({ jobId });
      }
      case "describejobs":
        return Response.json({ jobs: body.jobs.flatMap((id: string) => this.jobs.get(id) ?? []) });
      case "listjobs":
        return Response.json({
          jobSummaryList: [...this.jobs.values()].filter((job) => job.jobName === body.filters[0].values[0]),
        });
      case "terminatejob":
        this.jobs.get(body.jobId)!.terminated = body.reason;
        return new Response(); // as documented
      default:
        throw new Error(`unexpected operation ${operation}`);
    }
  }

  private async s3(url: URL, request: Request): Promise<Response> {
    const key = decodeURIComponent(url.pathname.slice(1));
    const uploadId = url.searchParams.get("uploadId");
    if (request.method === "POST" && url.searchParams.has("uploads")) {
      const id = `${crypto.randomUUID()}+/_.=`; // must survive URLs
      this.uploads.set(id, { key, parts: new Map() });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (uploadId !== null) {
      if (this.uploads.get(uploadId)?.key !== key) {
        return new Response("<Error><Code>NoSuchUpload</Code></Error>", { status: 404 });
      }
      if (request.method === "POST") {
        const xml = await request.text();
        const listed = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g)];
        const { parts } = this.uploads.get(uploadId)!;
        if (listed.length === 0 || listed.some(([, number, etag]) => parts.get(Number(number)) !== etag)) {
          return new Response("<Error><Code>InvalidPart</Code></Error>", { status: 400 });
        }
        this.put(key, xml);
      }
      this.uploads.delete(uploadId);
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (request.method === "PUT") {
      this.put(key, new Uint8Array(await request.arrayBuffer()));
      return new Response(null);
    }
    const object = this.objects.get(key);
    if (!object) {
      // As for a client without permission to list the bucket
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    }
    const size = object.body.byteLength;
    if (request.headers.get("range") === "bytes=0-0") {
      if (size === 0) return new Response("<Error><Code>InvalidRange</Code></Error>", { status: 416 });
      return new Response(object.body.slice(0, 1), { status: 206, headers: { "content-range": `bytes 0-0/${size}` } });
    }
    return new Response(object.body, {
      headers: { "content-type": object.type, "content-length": String(size), etag: '"e"' },
    });
  }
}
