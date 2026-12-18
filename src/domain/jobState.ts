export type JobStatus =
  | 'uploading'
  | 'queued'
  | 'running'
  | 'cancel_requested'
  | 'canceled'
  | 'succeeded'
  | 'failed';

export type JobEvent =
  | 'enqueued'
  | 'enqueue_failed'
  | 'worker_started'
  | 'worker_succeeded'
  | 'worker_failed'
  | 'user_cancel'
  | 'worker_stopped'
  | 'deadline_exceeded';

export type JobState = { status: JobStatus; failedByTimeout: boolean };

export type ApplyEventResult =
  | { ok: true; next: JobState }
  | { ok: false; error: 'invalid_transition' };

export type Deadlines = {
  /** Maximum time a job may stay queued, in milliseconds. */
  queuedMaxMs: number;
  /** Maximum time a job may stay running, in milliseconds. */
  runningMaxMs: number;
};

const TERMINAL: ReadonlySet<JobStatus> = new Set<JobStatus>(['canceled', 'succeeded', 'failed']);

export function isTerminal(s: JobStatus): boolean {
  return TERMINAL.has(s);
}

const to = (status: JobStatus, failedByTimeout = false): ApplyEventResult => ({
  ok: true,
  next: { status, failedByTimeout },
});

const INVALID: ApplyEventResult = { ok: false, error: 'invalid_transition' };

/** Worker events that a timed-out failed job still accepts, mapped to the status they apply. */
const LATE_WORKER_STATUS: Partial<Record<JobEvent, JobStatus>> = {
  worker_succeeded: 'succeeded',
  worker_failed: 'failed',
  worker_stopped: 'canceled',
};

export function applyEvent(s: JobState, e: JobEvent): ApplyEventResult {
  switch (s.status) {
    case 'uploading':
      if (e === 'enqueued') return to('queued');
      if (e === 'enqueue_failed') return to('failed');
      return INVALID;
    case 'queued':
      if (e === 'worker_started') return to('running');
      if (e === 'user_cancel') return to('canceled');
      if (e === 'worker_failed') return to('failed');
      if (e === 'deadline_exceeded') return to('failed', true);
      return INVALID;
    case 'running':
      if (e === 'worker_succeeded') return to('succeeded');
      if (e === 'worker_failed') return to('failed');
      if (e === 'user_cancel') return to('cancel_requested');
      if (e === 'deadline_exceeded') return to('failed', true);
      return INVALID;
    case 'cancel_requested':
      if (e === 'worker_stopped') return to('canceled');
      if (e === 'worker_succeeded') return to('succeeded');
      if (e === 'worker_failed') return to('failed');
      if (e === 'deadline_exceeded') return to('failed', true);
      return INVALID;
    case 'failed': {
      const late = s.failedByTimeout ? LATE_WORKER_STATUS[e] : undefined;
      return late ? to(late) : INVALID;
    }
    default:
      return INVALID;
  }
}

export function evaluateDeadline(
  j: { status: JobStatus; queuedAt: Date; startedAt?: Date },
  now: Date,
  cfg: Deadlines,
): 'ok' | 'timeout' {
  if (j.status === 'queued') {
    return now.getTime() - j.queuedAt.getTime() > cfg.queuedMaxMs ? 'timeout' : 'ok';
  }
  // A cancellation is pending until the worker confirms it stopped. If the
  // worker never reports, the job must still time out like a running one or it
  // holds the user's active-job allowance forever.
  if (j.status === 'running' || j.status === 'cancel_requested') {
    const since = (j.startedAt ?? j.queuedAt).getTime();
    return now.getTime() - since > cfg.runningMaxMs ? 'timeout' : 'ok';
  }
  return 'ok';
}
