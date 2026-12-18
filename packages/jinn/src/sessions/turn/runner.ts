import { resolveTurnLimits } from "../../shared/config.js";
import { logger } from "../../shared/logger.js";
import { detectRateLimit, isDeadSessionError } from "../../shared/rateLimit.js";
import { isInterruptibleEngine, type EngineResult, type Session } from "../../shared/types.js";
import { completedStreamedBlockIds } from "../../gateway/streamed-blocks.js";
import {
  deletePartialMessages,
  getPartialMessages,
  getSession,
  settlePartialMessages,
  updateSession,
  type UpdateSessionFields,
} from "../registry.js";
import { createPartialStreamWriter } from "../partial-stream.js";
import { isDurableWorkflowUserMessageInterruption } from "../workflow-interruptions.js";
import { runEngineAttempt, resolveModelFallback, type EngineAttempt } from "./engine-run.js";
import { armTurnHeartbeat } from "./heartbeat.js";
import { preflightTurn, warnIfNearUsageLimit } from "./preflight.js";
import { runRateLimitTurn } from "./rate-limit-turn.js";
import { clearDeadEngineSession, settleAnsweredTurn, settleRefusedTurn, settleThrownTurn } from "./settle.js";
import { clearSupersededTurnMeta, isTurnSuperseded } from "./superseded.js";
import type { TurnInput, TurnRun, TurnSurface } from "./types.js";

/**
 * Run one turn, from preflight to terminal receipt, for every transport.
 *
 * The caller has already begun the attempt and owns the queue slot; this owns
 * everything between. Both the connector runner and the web runner call it, and
 * the only thing they supply differently is the `TurnSurface`.
 */
export async function runTurn(input: TurnInput, surface: TurnSurface): Promise<void> {
  const sessionId = input.session.id;
  const terminalFields = (): UpdateSessionFields => input.terminalFields?.() ?? {};

  const plan = preflightTurn(input);
  if (!plan.ok) {
    await settleRefusedTurn(input, surface, plan.error, terminalFields);
    return;
  }

  logger.info(`Session ${sessionId} running engine "${plan.engineName}" (model: ${plan.model || "default"})`);
  await surface.started();
  await warnIfNearUsageLimit(input, plan, surface);

  const run: TurnRun = {
    input,
    plan,
    surface,
    heartbeat: armTurnHeartbeat(sessionId, input.attemptToken),
    partialStream: createPartialStreamWriter(sessionId),
    turnStartedAt: Date.now(),
    terminalFields,
  };

  // One deadline for the whole turn: the model-fallback retry runs a second
  // engine attempt inside runEngineWithModelFallback and must not inherit a
  // fresh one, or a turn could pin the queue twice over.
  const watchdog = armTurnWatchdog(run, resolveTurnLimits(input.config).timeoutMs);

  try {
    const { attempt, model } = await Promise.race([
      runEngineWithModelFallback(run),
      watchdog.expired,
    ]);
    watchdog.clear();
    run.heartbeat.stop();
    await concludeTurn(run, attempt, model);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Session ${sessionId} error: ${errMsg}`);
    if (claimSettleableSession(run, "error")) await settleThrownTurn(run, errMsg);
  } finally {
    watchdog.clear();
    run.heartbeat.stop();
  }
}

/**
 * Wall-clock ceiling for one turn, armed once the turn is live. A turn whose
 * engine never emits a terminal event used to pin its session's queue slot for
 * as long as that engine's own backstop waited; the turn pipeline owns the
 * queue slot, so it — not each engine — is the authority on how long a turn
 * may hold one.
 */
interface TurnWatchdog {
  /**
   * Rejects with the timeout error only after the deadline fired AND the kill
   * grace ran out with the engine still pending; the runner's catch settles
   * the turn from there. A turn that resolves first disarms it in `clear()`.
   */
  expired: Promise<never>;
  clear(): void;
}

/**
 * How long a killed engine gets to settle its own turn before the pipeline
 * force-settles it. Sized to outlive the SIGTERM→SIGKILL escalation inside
 * every interruptible engine's kill() (2s, e.g. omp.ts), so a child that only
 * dies on SIGKILL still has its close handler a chance to resolve the turn
 * itself — the pipeline settles only what the engine could not.
 */
const KILL_GRACE_MS = 5_000;

function armTurnWatchdog(run: TurnRun, timeoutMs: number): TurnWatchdog {
  const sessionId = run.input.session.id;
  // Carried by the kill reason and the force-settle error alike, so the
  // receipt names the timeout and the knob that sizes it.
  const timeoutMessage = `Turn timed out after ${timeoutMs}ms (sessions.turnTimeoutMs)`;

  let graceTimer: NodeJS.Timeout | undefined;
  let giveUp!: (err: Error) => void;
  // Executor form: the repo's ES2022 lib has no Promise.withResolvers.
  const expired = new Promise<never>((_, reject) => { giveUp = reject; });

  const deadline = setTimeout(() => {
    logger.warn(`Session ${sessionId} exceeded its ${timeoutMs}ms turn timeout; killing the engine turn`);
    const { engine, engineName } = run.plan;
    if (isInterruptibleEngine(engine)) {
      engine.kill(sessionId, timeoutMessage);
    } else {
      // Nothing to kill: the grace period below still ends the turn, so the
      // queue slot frees either way.
      logger.warn(`Session ${sessionId} engine "${engineName}" exposes no kill(); the turn settles when the grace expires`);
    }
    graceTimer = setTimeout(() => giveUp(new Error(timeoutMessage)), KILL_GRACE_MS);
    graceTimer.unref?.();
  }, timeoutMs);
  deadline.unref?.();

  return {
    expired,
    clear() {
      clearTimeout(deadline);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    },
  };
}

/** Run the engine, retrying once on a model Claude has since withdrawn. */
async function runEngineWithModelFallback(run: TurnRun): Promise<{ attempt: EngineAttempt; model: string | undefined }> {
  let model = run.plan.model;
  let attempt = await runEngineAttempt({ ...run, model });

  const retryModel = await resolveModelFallback(run.input, run.plan, attempt.result, model);
  if (retryModel) {
    deletePartialMessages(run.input.session.id);
    model = retryModel;
    updateSession(run.input.session.id, { model: retryModel, lastError: null });
    attempt = await runEngineAttempt({ ...run, model });
  }
  return { attempt, model };
}

/**
 * The session this turn belongs to, or undefined when the result no longer has
 * anywhere to land: the session was deleted, or it has since switched engines
 * and this answer came from the old one.
 */
function claimSettleableSession(run: TurnRun, what: "result" | "error"): Session | undefined {
  const sessionId = run.input.session.id;
  const live = getSession(sessionId);
  if (!live) {
    deletePartialMessages(sessionId);
    logger.warn(`Dropping engine ${what} for deleted session ${sessionId}`);
    return undefined;
  }
  if (live.engine !== run.plan.engineName) {
    deletePartialMessages(sessionId);
    clearSupersededTurnMeta(sessionId);
    logger.info(`Dropping stale ${run.plan.engineName} ${what} for session ${sessionId}; session now uses ${live.engine}`);
    return undefined;
  }
  return live;
}

/**
 * Was this turn's answer preempted before it could land? A newer user message,
 * a stop, a workflow interruption, or another turn taking the attempt all mean
 * the same thing: settle as interrupted and say nothing to anyone.
 */
function wasQuietlyPreempted(run: TurnRun, live: Session, result: EngineResult, superseded: boolean): boolean {
  const completionTurn = (live.attemptTurn ?? 0) + 1;
  if (isDurableWorkflowUserMessageInterruption(live, completionTurn)) return true;
  if (result.error?.startsWith("Interrupted")) return true;
  if (live.attemptToken !== run.input.attemptToken || live.status !== "running") return true;
  return superseded;
}

/** Settle whichever terminal class this turn landed in. */
async function concludeTurn(run: TurnRun, attempt: EngineAttempt, model: string | undefined): Promise<void> {
  const sessionId = run.input.session.id;
  const live = claimSettleableSession(run, "result");
  if (!live) return;

  const result = attempt.result;
  const superseded = isTurnSuperseded(sessionId, run.turnStartedAt);
  const quietPreempted = wasQuietlyPreempted(run, live, result, superseded);

  // A stale engine-session id can carry text like "429" that would otherwise
  // read as a rate limit, so dead sessions are cleared before that check.
  const dead = !quietPreempted && isDeadSessionError(result);
  if (dead) clearDeadEngineSession(sessionId, run.plan.engineName);
  const rateLimit = !quietPreempted && !dead ? detectRateLimit(result) : { limited: false as const };

  // Keep the same completed evidence the live view kept — interim prose, tools,
  // media, delegation blocks — and drop exact streamed copies of the result,
  // which the canonical final row replaces.
  const streamedBlocks = getPartialMessages(sessionId);
  settlePartialMessages(sessionId, completedStreamedBlockIds({
    quietPreempted,
    rateLimited: rateLimit.limited,
    result: result.result,
    error: result.error,
    streamedBlocks,
  }));

  if (rateLimit.limited) {
    await runRateLimitTurn({
      input: run.input,
      plan: run.plan,
      surface: run.surface,
      systemPrompt: attempt.systemPrompt,
      platformContextRefresh: attempt.contextRefresh,
      platformContextFingerprint: attempt.fingerprint,
      rateLimit,
      originalResult: result,
      terminalFields: run.terminalFields,
    });
    return;
  }

  const streamedThrough = streamedBlocks.reduce((latest, message) => Math.max(latest, message.timestamp), 0);
  // A turn killed before it emitted anything is one the engine never began, so
  // its prompt is absent from the engine's own transcript. Anything it did emit
  // proves the engine read the prompt and recorded it.
  const enginePromptRead = !quietPreempted || streamedBlocks.length > 0;
  await settleAnsweredTurn(run, attempt, model, { quietPreempted, streamedThrough, superseded, enginePromptRead });
}
