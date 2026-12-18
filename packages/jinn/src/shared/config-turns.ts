import type { JinnConfig } from "./types.js";

/** Shape-check the three turn-admission keys in `sessions`. They are read on
 *  every dispatch, so a wrong type would not fail at load — it would fail the
 *  first time a turn is admitted, deep in the queue. */
export function validateSessionTurnLimits(sessions: unknown): string[] {
  if (sessions === undefined) return [];
  if (typeof sessions !== "object" || sessions === null || Array.isArray(sessions)) {
    return ["sessions must be a mapping"];
  }
  const s = sessions as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of ["maxConcurrentTurns", "maxConcurrentTurnsPerEmployee", "turnTimeoutMs"] as const) {
    const value = s[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 1)) {
      problems.push(`sessions.${key} must be a number >= 1 (got ${JSON.stringify(value)})`);
    }
  }
  return problems;
}

/** Turn admission and watchdog limits, resolved from `sessions.*` with the
 *  documented defaults and clamps applied. The session queue reads the two
 *  concurrency bounds before it starts a turn; the turn watchdog reads
 *  `timeoutMs` before it arms. */
export interface TurnLimits {
  /** Gateway-wide ceiling on simultaneously running turns. */
  maxConcurrent: number;
  /** Ceiling on simultaneously running turns owned by one employee. */
  maxConcurrentPerEmployee: number;
  /** Wall-clock ceiling for a single turn, in ms. */
  timeoutMs: number;
}

export const DEFAULT_MAX_CONCURRENT_TURNS = 16;
export const DEFAULT_MAX_CONCURRENT_TURNS_PER_EMPLOYEE = 4;
/** Twelve hours leaves room for a genuinely long build or migration while
 *  bounding an orphaned process to half a day. An operator who needs longer
 *  can stop the turn and resume; the gateway must not wait forever on a
 *  process it can no longer observe. */
export const DEFAULT_TURN_TIMEOUT_MS = 12 * 60 * 60 * 1000;

function clampTurnLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function resolveTurnLimits(config: JinnConfig): TurnLimits {
  const sessions = config.sessions;
  return {
    maxConcurrent: clampTurnLimit(sessions?.maxConcurrentTurns, DEFAULT_MAX_CONCURRENT_TURNS, 1, 256),
    maxConcurrentPerEmployee: clampTurnLimit(
      sessions?.maxConcurrentTurnsPerEmployee, DEFAULT_MAX_CONCURRENT_TURNS_PER_EMPLOYEE, 1, 64,
    ),
    timeoutMs: clampTurnLimit(sessions?.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS, 1, 30 * 24 * 60 * 60 * 1000),
  };
}
