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

type Transitions = Partial<Record<JobEvent, JobStatus>>;

/** `deadline_exceeded` is the only event that yields a timeout failure. */
const TRANSITIONS: Partial<Record<JobStatus, Transitions>> = {
  uploading: { enqueued: 'queued', enqueue_failed: 'failed' },
  queued: {
    worker_started: 'running',
    user_cancel: 'canceled',
    worker_failed: 'failed',
    deadline_exceeded: 'failed',
  },
  running: {
    worker_succeeded: 'succeeded',
    worker_failed: 'failed',
    user_cancel: 'cancel_requested',
    deadline_exceeded: 'failed',
  },
  cancel_requested: {
    worker_stopped: 'canceled',
    worker_succeeded: 'succeeded',
    worker_failed: 'failed',
    deadline_exceeded: 'failed',
  },
};

/** Worker events that a timed-out failed job still accepts, mapped to the status they apply. */
const LATE_WORKER_STATUS: Transitions = {
  worker_succeeded: 'succeeded',
  worker_failed: 'failed',
  worker_stopped: 'canceled',
};

export function applyEvent(s: JobState, e: JobEvent): ApplyEventResult {
  const timedOut = s.status === 'failed' && s.failedByTimeout;
  const next = (timedOut ? LATE_WORKER_STATUS : TRANSITIONS[s.status])?.[e];
  return next ? to(next, e === 'deadline_exceeded') : INVALID;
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
