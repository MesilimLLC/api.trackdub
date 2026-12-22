import { AwsClient } from "aws4fetch";
import type { DubConfig } from "@/config/env";

/** Requests to the control plane. An upload that passes through the Worker has no time limit of its own. */
const TIMEOUT_MS = 15_000;

/**
 * A failed AWS request. `uncertain` means that AWS may still have carried it out: no response, a timeout, or a server error.
 * Its message has no URL, because URLs can be pre-signed.
 */
export class AwsError extends Error {
  readonly status: number | null;
  readonly code: string;

  constructor(operation: string, status: number | null, code: string) {
    super(`${operation} failed: ${status ?? "no response"} ${code}`);
    this.name = "AwsError";
    this.status = status;
    this.code = code;
  }

  get uncertain(): boolean {
    return this.status === null || this.status >= 500 || this.status === 408 || /timeout|timedout/i.test(this.code);
  }

  get throttled(): boolean {
    return this.status === 429 || /throttl|toomanyrequests/i.test(this.code);
  }
}

/** Answers to CompleteMultipartUpload that are about the client's parts. Anything else is a problem of this service. */
export const UPLOAD_ERRORS: ReadonlySet<string> = new Set([
  "EntityTooSmall",
  "InvalidPart",
  "InvalidPartOrder",
  "NoSuchUpload",
]);

/** The parts of a Batch job that this Worker uses (`ecsProperties` jobs, as in trackdub-cloud's infra/production). */
export interface BatchJob {
  jobId: string;
  jobName: string;
  jobQueue: string;
  status: "SUBMITTED" | "PENDING" | "RUNNABLE" | "STARTING" | "RUNNING" | "SUCCEEDED" | "FAILED";
  statusReason?: string;
  /** Epoch milliseconds. */
  stoppedAt?: number;
  attempts?: { taskProperties?: { taskArn?: string; containers?: { exitCode?: number }[] }[] }[];
  ecsProperties?: { taskProperties?: { taskArn?: string }[] };
}

export interface SubmitJobInput {
  jobName: string;
  parameters: Record<string, string>;
  environment: Record<string, string>;
}

function encodeKey(key: string): string {
  // The URL parser would resolve "." and "..", and the request would be signed for another object.
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("Invalid object key");
  }
  return key
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
}

function xmlValue(xml: string, tag: string): string | null {
  const value = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml)?.[1];
  return value === undefined
    ? null
    : value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** If the answer breaks off, the outcome is as unknown as without an answer. */
async function readText(operation: string, response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    throw new AwsError(operation, null, err instanceof Error ? err.name : "unknown");
  }
}

/** The few S3 and Batch operations that dubbing needs. */
export class Aws {
  private readonly client: AwsClient;

  constructor(private readonly config: DubConfig) {
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
    });
  }

  private objectUrl(key: string, query: Record<string, string> = {}): URL {
    const url = new URL(
      `https://${this.config.mediaBucket}.s3.${this.config.region}.amazonaws.com/${encodeKey(key)}`,
    );
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  /** One attempt only: repeating a request whose outcome is unknown could start a second job. */
  private async send(
    operation: string,
    service: "s3" | "batch",
    url: URL,
    init: RequestInit,
    timeoutMs: number | null = TIMEOUT_MS,
  ): Promise<Response> {
    const request = await this.client.sign(url.toString(), { ...init, aws: { service } });
    let response: Response;
    try {
      response = await fetch(request, timeoutMs === null ? {} : { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new AwsError(operation, null, err instanceof Error ? err.name : "unknown");
    }
    if (response.ok) return response;
    const body = await response.text().catch(() => "");
    const code =
      response.headers.get("x-amzn-errortype")?.split(":")[0] ?? xmlValue(body, "Code") ?? "unknown";
    throw new AwsError(operation, response.status, code);
  }

  // --- S3 ---

  /** A URL for one request. Every header given here is signed, so the client must send the same values. */
  async presign(
    method: "GET" | "PUT",
    key: string,
    expiresSeconds: number,
    options: { query?: Record<string, string>; headers?: Record<string, string> } = {},
  ): Promise<string> {
    const url = this.objectUrl(key, { ...options.query, "X-Amz-Expires": String(expiresSeconds) });
    const signed = await this.client.sign(url.toString(), {
      method,
      headers: options.headers ?? {},
      aws: { service: "s3", signQuery: true, allHeaders: true },
    });
    // The signature is for "%20", but URLSearchParams writes a space as "+". A real plus sign is already "%2B".
    return signed.url.replaceAll("+", "%20");
  }

  /**
   * Null when the object doesn't exist. This Worker may not list the bucket, so S3 answers "access denied" for that, as
   * it would for a missing permission. Problems with the credentials or the bucket have other codes.
   */
  private async orMissing<T>(request: Promise<T>): Promise<T | null> {
    try {
      return await request;
    } catch (err) {
      if (err instanceof AwsError && ["NoSuchKey", "AccessDenied"].includes(err.code)) return null;
      throw err;
    }
  }

  async objectSize(key: string): Promise<number | null> {
    // Not HEAD: its errors have no code, so a wrong key or bucket would look like a missing object
    const init = { method: "GET", headers: { range: "bytes=0-0" } };
    try {
      const response = await this.orMissing(this.send("GetObject", "s3", this.objectUrl(key), init));
      await response?.body?.cancel();
      if (!response) return null;
      const size = /^bytes 0-0\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
      if (size === undefined) throw new AwsError("GetObject", response.status, "InvalidContentRange");
      return Number(size);
    } catch (err) {
      if (err instanceof AwsError && err.code === "InvalidRange") return 0; // empty, so it has no first byte
      throw err;
    }
  }

  getObject(key: string): Promise<Response | null> {
    return this.orMissing(this.send("GetObject", "s3", this.objectUrl(key), { method: "GET" }, null));
  }

  async getJson(key: string): Promise<unknown> {
    const response = await this.orMissing(this.send("GetObject", "s3", this.objectUrl(key), { method: "GET" }));
    return response === null ? null : response.json().catch(() => null);
  }

  async putObject(key: string, body: Blob, contentType: string): Promise<void> {
    const headers = { "content-type": contentType };
    await this.send("PutObject", "s3", this.objectUrl(key), { method: "PUT", headers, body }, null);
  }

  async createMultipartUpload(key: string, contentType: string): Promise<string> {
    const headers = { "content-type": contentType };
    const response = await this.send("CreateMultipartUpload", "s3", this.objectUrl(key, { uploads: "" }), {
      method: "POST",
      headers,
    });
    const uploadId = xmlValue(await readText("CreateMultipartUpload", response), "UploadId");
    if (!uploadId) throw new AwsError("CreateMultipartUpload", response.status, "InvalidResponse");
    return uploadId;
  }

  /** `etags` must be validated: they become part of an XML document. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    const body = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts
      .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`)
      .join("")}</CompleteMultipartUpload>`;
    const response = await this.send(
      "CompleteMultipartUpload",
      "s3",
      this.objectUrl(key, { uploadId }),
      { method: "POST", headers: { "content-type": "application/xml" }, body },
      60_000,
    );
    // S3 can report an error after it has already sent the status 200
    const text = await readText("CompleteMultipartUpload", response);
    if (text.includes("<Error>")) {
      const code = xmlValue(text, "Code") ?? "unknown";
      throw new AwsError("CompleteMultipartUpload", UPLOAD_ERRORS.has(code) ? 400 : 500, code);
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.send("AbortMultipartUpload", "s3", this.objectUrl(key, { uploadId }), { method: "DELETE" });
    } catch (err) {
      if (!(err instanceof AwsError) || err.code !== "NoSuchUpload") throw err; // else it is already gone
    }
  }

  // --- Batch ---

  private batchRequest(operation: string, body: unknown): Promise<Response> {
    const url = new URL(`https://batch.${this.config.region}.amazonaws.com/v1/${operation.toLowerCase()}`);
    return this.send(operation, "batch", url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async batch<T>(operation: string, body: unknown): Promise<T> {
    const response = await this.batchRequest(operation, body);
    try {
      return (await response.json()) as T;
    } catch {
      throw new AwsError(operation, null, "InvalidResponse"); // accepted, but the answer was lost
    }
  }

  async submitJob(input: SubmitJobInput): Promise<string> {
    const { jobId } = await this.batch<{ jobId?: string }>("SubmitJob", {
      jobName: input.jobName,
      jobQueue: this.config.jobQueue,
      jobDefinition: this.config.jobDefinition,
      parameters: input.parameters,
      ecsPropertiesOverride: {
        taskProperties: [
          {
            containers: [
              {
                name: "trackdub",
                environment: Object.entries(input.environment).map(([name, value]) => ({ name, value })),
              },
            ],
          },
        ],
      },
      tags: { Project: this.config.projectTag },
    });
    if (!jobId) throw new AwsError("SubmitJob", null, "InvalidResponse");
    return jobId;
  }

  /** At most 100 IDs. Unknown jobs are missing from the result. */
  async describeJobs(jobIds: string[]): Promise<BatchJob[]> {
    return (await this.batch<{ jobs?: BatchJob[] }>("DescribeJobs", { jobs: jobIds })).jobs ?? [];
  }

  /** IDs of the queue's jobs with this name, in any state. */
  async findJobs(jobName: string): Promise<string[]> {
    const { jobSummaryList } = await this.batch<{ jobSummaryList?: { jobId: string; jobName: string }[] }>(
      "ListJobs",
      { jobQueue: this.config.jobQueue, filters: [{ name: "JOB_NAME", values: [jobName] }] },
    );
    return (jobSummaryList ?? []).filter((job) => job.jobName === jobName).map((job) => job.jobId);
  }

  async terminateJob(jobId: string, reason: string): Promise<void> {
    await this.batchRequest("TerminateJob", { jobId, reason }); // the answer has no content
  }
}
