import { closeSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";

/**
 * Serialize a schema migration across processes with an exclusive lock file.
 *
 * SQLite's busy handler makes individual statements wait, but initialization is
 * a sequence - preflight read, pre-migration snapshot, then a multi-statement
 * migration. Processes that race the sequence can exhaust every busy budget and
 * report SQLITE_READONLY on a header rewrite, which is what made the Windows CI
 * leg fail on a different multi-process test each run (#121). O_EXCL acquisition
 * is atomic without opening a SQLite connection, so losers wait before touching
 * the database instead of contending inside it.
 *
 * Crash safety does not rely on a timeout alone: a lock names its owner's pid
 * and creation time, and is reclaimed when that pid is gone or the record is
 * older than the stale bound. A process killed mid-migration therefore cannot
 * wedge every future boot. The wait has its own ceiling so a genuinely stuck
 * holder fails with an actionable path rather than blocking forever.
 */

const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_STALE_MS = 5 * 60_000;
const POLL_MS = 25;

export interface InitLockOptions {
  /** How long to wait for a live holder before failing. */
  waitMs?: number;
  /** Age at which a lock is reclaimable even if its pid looks alive. */
  staleMs?: number;
  /** Overrides for tests; production uses the platform clock and sleep. */
  now?: () => number;
  sleep?: (ms: number) => void;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when the lock names a dead process or is older than the stale bound. */
function isStaleLock(lockPath: string, staleMs: number, now: number): boolean {
  try {
    const [rawPid, rawAt] = readFileSync(lockPath, "utf8").trim().split(/\s+/);
    const pid = Number(rawPid);
    const at = Number(rawAt);
    if (!Number.isFinite(pid) || !Number.isFinite(at)) return true;
    return now - at > staleMs || !isProcessAlive(pid);
  } catch {
    // Unreadable/malformed: a writer may be between create and write, so only
    // reclaim when the file itself is old enough to be abandoned.
    try {
      return now - statSync(lockPath).mtimeMs > staleMs;
    } catch {
      return true;
    }
  }
}

function tryCreateLock(lockPath: string, now: () => number): boolean {
  try {
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, `${process.pid} ${now()}`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

function releaseLock(lockPath: string): void {
  try {
    const [pid] = readFileSync(lockPath, "utf8").split(/\s+/);
    // Only the owner may remove its lock: a reclaimer may already have handed
    // it to another process by the time this callback runs.
    if (Number(pid) === process.pid) rmSync(lockPath, { force: true });
  } catch {
    /* another initializer already reclaimed it */
  }
}

function removeStaleLock(lockPath: string): void {
  try {
    rmSync(lockPath, { force: true });
  } catch {
    /* raced with another reclaimer */
  }
}

function acquireLock(lockPath: string, options: InitLockOptions): () => void {
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepSync;
  const deadline = now() + waitMs;

  for (;;) {
    if (tryCreateLock(lockPath, now)) return () => releaseLock(lockPath);
    if (isStaleLock(lockPath, staleMs, now())) {
      removeStaleLock(lockPath);
      continue;
    }
    if (now() >= deadline) {
      throw new Error(
        `Timed out after ${Math.round(waitMs / 1000)}s waiting for another process to initialize the session database. ` +
          `If no Jinn process is starting, remove ${lockPath} and retry.`,
      );
    }
    sleep(POLL_MS);
  }
}

/** Run `fn` while holding `lockPath`; always release on return or throw. */
export function withInitLock<T>(lockPath: string, fn: () => T, options: InitLockOptions = {}): T {
  const release = acquireLock(lockPath, options);
  try {
    return fn();
  } finally {
    release();
  }
}
