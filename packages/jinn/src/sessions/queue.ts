import { DEFAULT_MAX_CONCURRENT_TURNS, DEFAULT_MAX_CONCURRENT_TURNS_PER_EMPLOYEE } from "../shared/config.js";
import { getQueueItem, markQueueItemRunning, markQueueItemCompleted } from "./registry.js";

/** Turn admission bounds, resolved from `sessions.*` in config.yaml. */
export interface SessionQueueLimits {
  /** Gateway-wide ceiling on simultaneously running turns. */
  maxConcurrent: number;
  /** Ceiling on simultaneously running turns owned by one employee. */
  maxConcurrentPerEmployee: number;
}

export class SessionQueue {
  private queues = new Map<string, Promise<void>>();
  /** Turn admission: per-session serialization alone bounds nothing globally,
   *  so without these two ceilings an org of many employees can spawn an
   *  unbounded number of CLI processes at once. A turn waits here instead. */
  private readonly limits: SessionQueueLimits;
  private activeTurns = 0;
  private activeByEmployee = new Map<string, number>();
  /** Resolvers for turns waiting on a slot, woken whenever one is released
   *  (or admission closes) so they can re-check. */
  private slotWaiters: Array<() => void> = [];
  /** Shutdown has begun: no new turn may be claimed. Pending queue rows stay
   *  pending so the next boot's recovery sweep owns them. */
  private admissionClosed = false;
  /** Track which sessions are currently running */
  private running = new Set<string>();
  /** Track how many tasks exist per session key, including the active one. */
  private pending = new Map<string, number>();
  /** Track which session keys have been cancelled - queued tasks are skipped. */
  private cancelled = new Set<string>();
  /** Track which session keys are paused - queued tasks wait until resumed. */
  private paused = new Set<string>();
  /** Internal causal hold: a callback row owns the head, but waits for its
   * source session's completion backlog to reach a drain boundary. */
  private callbackDrainHeld = new Map<string, Set<string>>();
  /** Resolvers for tasks blocked on a paused session key, woken on resume. */
  private pauseWaiters = new Map<string, Array<() => void>>();
  /** Queue rows this process has already taken responsibility for. */
  private inFlightItems = new Set<string>();

  constructor(limits?: Partial<SessionQueueLimits>) {
    this.limits = {
      maxConcurrent: limits?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_TURNS,
      maxConcurrentPerEmployee:
        limits?.maxConcurrentPerEmployee ?? DEFAULT_MAX_CONCURRENT_TURNS_PER_EMPLOYEE,
    };
  }

  /**
   * Stop admitting new turns. Called at shutdown before the kill sweep: a task
   * that has not claimed its queue row yet leaves the row `pending`, so the
   * next boot's recovery sweep re-dispatches it instead of finding a turn that
   * never ran. Tasks that already claimed a row run to a settled state.
   */
  closeAdmission(): void {
    this.admissionClosed = true;
  }

  /**
   * Take a turn slot if both ceilings have room, or fail without blocking.
   * The two checks are one step so a waiter never holds a global slot while
   * starved of an employee slot — partial holds could deadlock the ceiling.
   */
  private tryAcquireTurnSlot(employee?: string): boolean {
    if (this.activeTurns >= this.limits.maxConcurrent) return false;
    if (employee && (this.activeByEmployee.get(employee) ?? 0) >= this.limits.maxConcurrentPerEmployee) {
      return false;
    }
    this.activeTurns += 1;
    if (employee) {
      this.activeByEmployee.set(employee, (this.activeByEmployee.get(employee) ?? 0) + 1);
    }
    return true;
  }

  private releaseTurnSlot(employee?: string): void {
    this.activeTurns -= 1;
    if (employee) {
      const used = (this.activeByEmployee.get(employee) ?? 1) - 1;
      if (used <= 0) this.activeByEmployee.delete(employee);
      else this.activeByEmployee.set(employee, used);
    }
    this.wakeSlotWaiters();
  }

  private wakeSlotWaiters(): void {
    const waiters = this.slotWaiters;
    if (waiters.length === 0) return;
    this.slotWaiters = [];
    for (const wake of waiters) wake();
  }

  /**
   * Block until a slot is free for this turn. Returns false when the session
   * was cancelled while waiting — the task must then not run. Waiting happens
   * inside the per-session chain, so a session only ever has one task here.
   */
  private async waitTurnSlot(sessionKey: string, employee?: string): Promise<boolean> {
    while (!this.cancelled.has(sessionKey)) {
      if (this.tryAcquireTurnSlot(employee)) return true;
      await new Promise<void>(resolve => this.slotWaiters.push(resolve));
    }
    return false;
  }

  /**
   * Check if a session is currently running.
   */
  isRunning(sessionKey: string): boolean {
    return this.running.has(sessionKey);
  }

  /**
   * Has this process already accepted `queueItemId` for execution? A row only
   * flips to `running` in the DB when its task actually starts, so one parked
   * behind a long turn still reads `pending` and is indistinguishable from an
   * orphan to a recovery sweep. This is what tells the two apart.
   */
  hasInFlightItem(queueItemId: string): boolean {
    return this.inFlightItems.has(queueItemId);
  }

  getPendingCount(sessionKey: string): number {
    const total = this.pending.get(sessionKey) || 0;
    return this.running.has(sessionKey) ? Math.max(0, total - 1) : total;
  }

  getTransportState(sessionKey: string, status?: "idle" | "running" | "error" | "waiting" | "interrupted"): "idle" | "queued" | "running" | "error" | "interrupted" {
    if (status === "error") return "error";
    if (status === "interrupted") return "interrupted";
    if (this.running.has(sessionKey)) return "running";
    if (this.getPendingCount(sessionKey) > 0) return "queued";
    return status === "running" ? "running" : "idle";
  }

  /**
   * Add a session key to the cancelled set and remove it from pending.
   * Any queued tasks for this key will be skipped when they next execute.
   */
  clearQueue(sessionKey: string): void {
    this.cancelled.add(sessionKey);
    this.pending.delete(sessionKey);
    this.callbackDrainHeld.delete(sessionKey);
    this.wakePauseWaiters(sessionKey);
    // A cancelled session may be parked in waitTurnSlot; without this wake it
    // would sit there until an unrelated turn releases a slot.
    this.wakeSlotWaiters();
  }

  /**
   * Remove a session key from the cancelled set.
   * Call this before dispatching a new message so subsequent tasks run normally.
   */
  clearCancelled(sessionKey: string): void {
    this.cancelled.delete(sessionKey);
  }

  pauseQueue(sessionKey: string): void {
    this.paused.add(sessionKey);
  }

  resumeQueue(sessionKey: string): void {
    this.paused.delete(sessionKey);
    this.wakePauseWaiters(sessionKey);
  }

  private wakePauseWaiters(sessionKey: string): void {
    const waiters = this.pauseWaiters.get(sessionKey);
    if (!waiters) return;
    this.pauseWaiters.delete(sessionKey);
    for (const wake of waiters) wake();
  }

  isPaused(sessionKey: string): boolean {
    return this.paused.has(sessionKey);
  }

  holdForCallbackDrain(sessionKey: string, queueItemId: string): void {
    const held = this.callbackDrainHeld.get(sessionKey) ?? new Set<string>();
    held.add(queueItemId);
    this.callbackDrainHeld.set(sessionKey, held);
  }

  releaseCallbackDrain(sessionKey: string, queueItemId: string): void {
    const held = this.callbackDrainHeld.get(sessionKey);
    held?.delete(queueItemId);
    if (held?.size === 0) this.callbackDrainHeld.delete(sessionKey);
    this.wakePauseWaiters(sessionKey);
  }

  isCallbackDrainHeld(sessionKey: string, queueItemId?: string): boolean {
    const held = this.callbackDrainHeld.get(sessionKey);
    return queueItemId ? held?.has(queueItemId) === true : Boolean(held?.size);
  }

  private async waitUntilRunnable(sessionKey: string, queueItemId?: string): Promise<void> {
    while (this.paused.has(sessionKey) || (
      queueItemId !== undefined && this.isCallbackDrainHeld(sessionKey, queueItemId)
    )) {
      await new Promise<void>(resolve => {
        const waiters = this.pauseWaiters.get(sessionKey) ?? [];
        waiters.push(resolve);
        this.pauseWaiters.set(sessionKey, waiters);
      });
    }
  }

  /**
   * Take ownership of a queue row for this task. Returns false when the row is
   * not claimable (gone, already taken, or raced by another claim) — the task
   * must then not run it.
   */
  private claimQueueItemRow(queueItemId: string, claimed: boolean): boolean {
    const item = getQueueItem(queueItemId);
    if (!item) return false;
    if (claimed) return item.status === "running";
    return item.status === "pending" && markQueueItemRunning(queueItemId);
  }

  /**
   * Settle a finished task's bookkeeping: release the turn slot, settle the
   * queue row, clear the running/pending markers. Split out of enqueue's
   * `finally` so that branch stays one call — the row must be marked done even
   * when the task threw, or the UI badge never drains.
   */
  private settleTask(
    sessionKey: string,
    queueItemId: string | undefined,
    queueItemStarted: boolean,
    slotHeld: boolean,
    employee: string | undefined,
  ): void {
    if (slotHeld) this.releaseTurnSlot(employee);
    if (queueItemId) {
      if (queueItemStarted) markQueueItemCompleted(queueItemId);
      this.inFlightItems.delete(queueItemId);
    }
    this.running.delete(sessionKey);
    this.decrementPending(sessionKey);
  }

  /**
   * Enqueue a task for a session. Tasks are serialized per session key.
   */
  async enqueue(
    sessionKey: string,
    fn: () => Promise<void>,
    queueItemId?: string,
    claimed = false,
    employee?: string,
  ): Promise<void> {
    if (queueItemId) this.inFlightItems.add(queueItemId);
    this.pending.set(sessionKey, (this.pending.get(sessionKey) || 0) + 1);
    const prev = this.queues.get(sessionKey) || Promise.resolve();
    const runTask = async () => {
      this.running.add(sessionKey);
      let queueItemStarted = false;
      let slotHeld = false;
      try {
        // Wait while paused — blocks until resumeQueue() wakes us (no polling)
        await this.waitUntilRunnable(sessionKey, queueItemId);
        // Admission closed (shutdown): claim nothing. The row stays `pending`
        // so the next boot's recovery sweep owns it, instead of flipping it to
        // a completed turn that never ran.
        if (this.admissionClosed) return;
        if (queueItemId) {
          if (!this.claimQueueItemRow(queueItemId, claimed)) return;
          queueItemStarted = true;
        }
        if (!this.cancelled.has(sessionKey)) {
          slotHeld = await this.waitTurnSlot(sessionKey, employee);
          if (slotHeld) await fn();
        }
      } finally {
        // In finally so an errored/cancelled task still settles (see settleTask).
        this.settleTask(sessionKey, queueItemId, queueItemStarted, slotHeld, employee);
      }
    };
    const next = prev.then(runTask, runTask);
    this.queues.set(sessionKey, next);
    void next.finally(() => {
      if (this.queues.get(sessionKey) === next) {
        this.queues.delete(sessionKey);
      }
    });
    return next;
  }

  private decrementPending(sessionKey: string): void {
    const remaining = (this.pending.get(sessionKey) || 1) - 1;
    if (remaining <= 0) {
      this.pending.delete(sessionKey);
      return;
    }
    this.pending.set(sessionKey, remaining);
  }
}
