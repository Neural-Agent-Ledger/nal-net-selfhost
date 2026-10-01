/**
 * What an account may ask the pool for, and the arithmetic of saying no.
 *
 * Pure on purpose: the hub feeds it counts it read and a clock, and a test can
 * drive it without a Durable Object. Nothing here writes anything.
 *
 * A limit of a NEGATIVE number means "no limit". Zero is a real limit and
 * means "none at all" -- that is how an account is paused without deleting it,
 * and the two must not collapse into each other.
 */

export interface Limits {
  jobsPerMinute: number;
  jobsPerDay: number;
  maxActiveJobs: number;
  requestsPerMinute: number;
}

export interface JobUsage {
  jobsThisMinute: number;
  jobsToday: number;
  /** Queued plus running, right now. */
  active: number;
}

export type RefusalCode = "jobs_per_minute" | "jobs_per_day" | "max_active_jobs" | "requests_per_minute";

export interface Refusal {
  code: RefusalCode;
  limit: number;
  /** Whole seconds until asking again can succeed; never below 1. */
  retryAfter: number;
}

/** Per-account overrides as stored; null means "use the pool default". */
export interface LimitOverrides {
  jobs_per_minute: number | null;
  jobs_per_day: number | null;
  max_active: number | null;
  requests_per_minute: number | null;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function minuteWindow(nowMs: number): string {
  return `m:${Math.floor(nowMs / MINUTE_MS)}`;
}

/** UTC day. Every account's day resets at the same moment, and it is this one. */
export function dayWindow(nowMs: number): string {
  return `d:${new Date(nowMs).toISOString().slice(0, 10)}`;
}

export function secondsToNextMinute(nowMs: number): number {
  return Math.max(1, Math.ceil((MINUTE_MS - (nowMs % MINUTE_MS)) / 1000));
}

export function secondsToNextDay(nowMs: number): number {
  return Math.max(1, Math.ceil((DAY_MS - (nowMs % DAY_MS)) / 1000));
}

function unlimited(limit: number): boolean {
  return limit < 0;
}

/**
 * The first limit this submit would break, or null if it may go ahead.
 *
 * Checked in order of what the caller can do about it soonest: a full minute
 * clears in seconds, a full day at midnight UTC, and too many jobs in flight
 * when one of them finishes -- which the hub cannot predict, so it names a
 * short retry and lets the caller come back.
 */
export function refuseJob(limits: Limits, usage: JobUsage, nowMs: number): Refusal | null {
  if (!unlimited(limits.jobsPerMinute) && usage.jobsThisMinute >= limits.jobsPerMinute) {
    return { code: "jobs_per_minute", limit: limits.jobsPerMinute, retryAfter: secondsToNextMinute(nowMs) };
  }
  if (!unlimited(limits.jobsPerDay) && usage.jobsToday >= limits.jobsPerDay) {
    return { code: "jobs_per_day", limit: limits.jobsPerDay, retryAfter: secondsToNextDay(nowMs) };
  }
  if (!unlimited(limits.maxActiveJobs) && usage.active >= limits.maxActiveJobs) {
    return { code: "max_active_jobs", limit: limits.maxActiveJobs, retryAfter: 5 };
  }
  return null;
}

export function refuseRequest(limits: Limits, requestsThisMinute: number, nowMs: number): Refusal | null {
  if (!unlimited(limits.requestsPerMinute) && requestsThisMinute >= limits.requestsPerMinute) {
    return { code: "requests_per_minute", limit: limits.requestsPerMinute, retryAfter: secondsToNextMinute(nowMs) };
  }
  return null;
}

export function effectiveLimits(defaults: Limits, own: LimitOverrides | null): Limits {
  if (!own) return { ...defaults };
  return {
    jobsPerMinute: own.jobs_per_minute ?? defaults.jobsPerMinute,
    jobsPerDay: own.jobs_per_day ?? defaults.jobsPerDay,
    maxActiveJobs: own.max_active ?? defaults.maxActiveJobs,
    requestsPerMinute: own.requests_per_minute ?? defaults.requestsPerMinute,
  };
}

/**
 * Headers in the shape OpenAI clients already read, so an SDK pointed at the
 * pool backs off by itself. `remaining` is after THIS request was counted.
 */
export function limitHeaders(limits: Limits, usage: JobUsage, nowMs: number): Record<string, string> {
  if (unlimited(limits.jobsPerMinute)) return {};
  return {
    "x-ratelimit-limit-requests": String(limits.jobsPerMinute),
    "x-ratelimit-remaining-requests": String(Math.max(0, limits.jobsPerMinute - usage.jobsThisMinute)),
    "x-ratelimit-reset-requests": `${secondsToNextMinute(nowMs)}s`,
  };
}
