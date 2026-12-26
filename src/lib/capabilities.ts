import { loadDubConfig } from "@/config/env";
import type { Bindings } from "@/types/env";

export interface DubCapabilities {
  jobIntake: boolean;
  upload: boolean;
  jobProcessing: boolean;
  outputDownload: boolean;
}

/**
 * Explicit deployment switch. It must only be enabled when the AWS Batch
 * environment is deployed and has been verified with real jobs.
 */
export function isDubProcessorReady(env: Bindings): boolean {
  return env.DUB_PROCESSOR_ENABLED === "true" && loadDubConfig(env) !== null;
}

export function dubCapabilities(env: Bindings, schemaReady: boolean): DubCapabilities {
  const jobProcessing = schemaReady && isDubProcessorReady(env);
  return {
    jobIntake: schemaReady && jobProcessing,
    upload: schemaReady && jobProcessing,
    jobProcessing: schemaReady && jobProcessing,
    outputDownload: schemaReady && loadDubConfig(env) !== null,
  };
}
