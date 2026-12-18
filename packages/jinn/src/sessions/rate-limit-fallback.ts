/**
 * Usage-limit engine substitution — rate-limit Branch A. When the limited
 * engine's chain has a healthy substitute, the turn is handed to it with
 * history, MCP, and the skill mount resolved for the substitute, and the
 * original execution lease is settled. Split from rate-limit-handler.ts so
 * substitution and wait-and-retry keep separate homes.
 */
import type { RateLimitHandlerOpts, RateLimitOutcome } from "./rate-limit-contract.js";
import { prepareExecution, type ExecutionLease } from "../shared/execution/index.js";
import { logger } from "../shared/logger.js";
import { resolveEngineSkillMount } from "../shared/skill-commands.js";
import { engineAvailable, type EngineName } from "../shared/models.js";
import { computeNextRetryDelayMs, rateLimitEngineLabel } from "../shared/rateLimit.js";
import { readEngineHealth, resolveHealthyFallbackEngine } from "../shared/engine-health.js";
import { beginEngineSubstitution } from "./engine-override.js";
import { resolveEngineRunMcp } from "./engine-run-mcp.js";
import { getSession, getMessages, updateSessionForAttempt, nextEngineSessionFields } from "./registry.js";

/**
 * Release an execution lease after a turn hand-off. Sync-back and cleanup are
 * best-effort: a failed teardown is logged, never thrown, so the recovery
 * path that follows is not failed by its own cleanup.
 */
export async function settleLease(lease: ExecutionLease): Promise<void> {
  try {
    await lease.syncBack();
  } catch (error) {
    logger.warn(`Execution sync-back failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try {
      await lease.cleanup();
    } catch (error) {
      logger.warn(`Execution cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Hand the turn to the first healthy engine in the limited one's chain.
 * Returns undefined when nothing in the chain can serve the turn, so the
 * caller falls through to wait-and-retry on the original engine.
 */
export async function substituteWithFallback(
  args: Pick<RateLimitHandlerOpts, "session" | "attemptToken" | "prompt" | "systemPrompt" | "cliFlags" | "attachments" | "config" | "engines" | "employee" | "rateLimit" | "hooks">,
): Promise<RateLimitOutcome | undefined> {
  const { session, attemptToken, prompt, systemPrompt, cliFlags, attachments, config, engines, employee, rateLimit, hooks } = args;
  const engineLabel = rateLimitEngineLabel(session.engine);
  // ── Branch A: hand the turn to this engine's chain ─────────────────────────
  const isUsable = (candidate: EngineName) => engines.has(candidate) && engineAvailable(config, candidate);
  const substituteName = resolveHealthyFallbackEngine(config, session.engine, isUsable, readEngineHealth());
  const substituteEngine = substituteName ? engines.get(substituteName) : undefined;
  if (substituteName && substituteEngine) {
    const { resumeAt } = computeNextRetryDelayMs(rateLimit.resetsAt);
    const until = resumeAt ?? new Date(Date.now() + 6 * 60 * 60_000);
    const syncSince = new Date().toISOString();
    const substituteLabel = rateLimitEngineLabel(substituteName);

    await hooks.onFallbackStart?.({ resumeAt: resumeAt ?? null, until, substitute: substituteName });

    const substitution = beginEngineSubstitution({
      session, attemptToken, config, employee, substitute: substituteName, until, syncSince,
      lastError: resumeAt
        ? `${engineLabel} usage limit — using ${substituteLabel} until ${resumeAt.toISOString()}`
        : `${engineLabel} usage limit — using ${substituteLabel} temporarily`,
    });
    if (!substitution) {
      await hooks.onCancelled?.();
      return { kind: "cancelled" };
    }

    const substituteResume = substitution.resumeSessionId;
    const history = getMessages(session.id)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => `${m.role.toUpperCase()}: ${m.content}`);
    const historyText = history.slice(-12).join("\n\n");
    const fallbackPrompt = substituteResume
      ? prompt
      : `Continue this conversation and respond to the last USER message.\n\nConversation so far:\n\n${historyText}`;

    const substituteMcp = resolveEngineRunMcp({ config, employee, engine: substituteName, sessionId: session.id });
    const fallbackLease = await prepareExecution(config.execution, {
      engineName: substituteName,
      ...(substitution.engineConfig.bin ? { engineBin: substitution.engineConfig.bin } : {}),
      sessionId: session.id,
      ...(substituteMcp.mcpConfigPath ? { mcpConfigPath: substituteMcp.mcpConfigPath } : {}),
      ...(substituteMcp.resolvedMcp ? { resolvedMcp: substituteMcp.resolvedMcp } : {}),
      ...(attachments?.length ? { attachments } : {}),
    });
    let fallbackResult;
    try {
      fallbackResult = await substituteEngine.run({
        prompt: fallbackLease.mapText?.(fallbackPrompt) ?? fallbackPrompt,
        resumeSessionId: substituteResume,
        systemPrompt: systemPrompt && fallbackLease.mapText
          ? fallbackLease.mapText(systemPrompt)
          : systemPrompt,
        cwd: fallbackLease.cwd,
        // The substitute runs as itself: its own binary, the MCP payload resolved for it,
        // and a model it actually serves — the limited engine's would be meaningless here.
        ...(fallbackLease.bin ? { bin: fallbackLease.bin } : {}),
        model: substitution.model ?? substitution.engineConfig.model,
        effortLevel: substitution.effortLevel,
        cliFlags: employee?.cliFlags ?? cliFlags,
        skillMount: resolveEngineSkillMount(employee?.skills),
        ...substituteMcp,
        ...(fallbackLease.resolvedMcp ? { resolvedMcp: fallbackLease.resolvedMcp } : {}),
        ...(fallbackLease.mcpConfigPath ? { mcpConfigPath: fallbackLease.mcpConfigPath } : {}),
        attachments: fallbackLease.attachments?.length ? fallbackLease.attachments : undefined,
        sessionId: session.id,
        ...(hooks.onFallbackStream ? { onStream: hooks.onFallbackStream } : {}),
      });
    } finally {
      await settleLease(fallbackLease);
    }

    // Persist the substitute's thread id so future fallbacks can resume it —
    // and so the mirror stops lying about which engine the id belongs to.
    const live = getSession(session.id);
    if (live && fallbackResult.sessionId) {
      updateSessionForAttempt(session.id, attemptToken, nextEngineSessionFields(live, substituteName, fallbackResult.sessionId));
    }

    await hooks.onFallbackComplete?.(fallbackResult);

    return { kind: "fallback", result: fallbackResult };
  }
}
