import { Hono } from "hono";
import { z } from "zod";
import { loadDubConfig } from "@/config/env";
import { AwsError } from "@/lib/aws";
import { timingSafeEqual } from "@/lib/crypto";
import { DubPipeline } from "@/lib/dub-pipeline";
import { ApiError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/env";

/**
 * POST /api/internal/batch-events — EventBridge reports that the state of a Batch job has changed.
 *
 * The event only says which job to look at. Its state is read from Batch, so repeated, late or forged events can't
 * change anything. Every answer but 2xx makes EventBridge try again later.
 */
export const batchEvents = new Hono<AppEnv>();

const eventSchema = z.object({
  eventId: z.string().max(128),
  batchJobId: z.string().uuid(),
});

batchEvents.use("*", async (c, next) => {
  const config = loadDubConfig(c.env);
  if (!config) throw ApiError.serviceUnavailable("Cloud dubbing is not configured");
  if (!timingSafeEqual(c.req.header("x-trackdub-callback-secret") ?? "", config.callbackSecret)) {
    throw ApiError.unauthorized();
  }
  await next();
});

batchEvents.post("/", validate("json", eventSchema), async (c) => {
  const { eventId, batchJobId } = c.get("valid_json");
  const fields = { requestId: c.get("requestId"), eventId, batchJobId };
  try {
    const known = await DubPipeline.from(c.env)!.syncBatchJob(batchJobId);
    if (!known) logger.warn("event for an unknown job", fields);
    return c.json({ known });
  } catch (err) {
    if (!(err instanceof AwsError)) throw err;
    logger.warn("event could not be processed", { ...fields, message: err.message });
    throw ApiError.serviceUnavailable("Try again later");
  }
});
