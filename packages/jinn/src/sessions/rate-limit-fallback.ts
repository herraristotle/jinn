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
import type { Engine } from "../shared/types.js";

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

/** The substitute resumes its own thread when it has one; otherwise replay the recent history. */
function substitutePrompt(
  prompt: string,
  substitution: SubstituteTurn["substitution"],
  session: RateLimitHandlerOpts["session"],
): string {
  if (substitution.resumeSessionId) return prompt;
  const history = getMessages(session.id)
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role.toUpperCase()}: ${m.content}`);
  return `Continue this conversation and respond to the last USER message.\n\nConversation so far:\n\n${history.slice(-12).join("\n\n")}`;
}

function limitMessage(engineLabel: string, substituteLabel: string, resumeAt: Date | undefined): string {
  return resumeAt
    ? `${engineLabel} usage limit — using ${substituteLabel} until ${resumeAt.toISOString()}`
    : `${engineLabel} usage limit — using ${substituteLabel} temporarily`;
}

function substitutionWindow(resetsAtSeconds?: number): { resumeAt?: Date; until: Date } {
  const { resumeAt } = computeNextRetryDelayMs(resetsAtSeconds);
  return { resumeAt, until: resumeAt ?? new Date(Date.now() + 6 * 60 * 60_000) };
}

interface SubstituteTurn {
  engine: Engine;
  lease: ExecutionLease;
  mcp: ReturnType<typeof resolveEngineRunMcp>;
  substitution: NonNullable<ReturnType<typeof beginEngineSubstitution>>;
  prompt: string;
  systemPrompt: string | undefined;
  cliFlags: RateLimitHandlerOpts["cliFlags"];
  employee: RateLimitHandlerOpts["employee"];
  sessionId: string;
  hooks: RateLimitHandlerOpts["hooks"];
}

/** Prompt and system prompt travel through the lease's text remapper (ssh) when it has one. */
function mappedRunInput(
  lease: ExecutionLease,
  prompt: string,
  systemPrompt: string | undefined,
): { prompt: string; systemPrompt: string | undefined } {
  return {
    prompt: lease.mapText?.(prompt) ?? prompt,
    systemPrompt: systemPrompt && lease.mapText ? lease.mapText(systemPrompt) : systemPrompt,
  };
}

/** The lease's target-resolved run fields, applied after the substitute's own MCP payload so the lease wins. */
function leaseRunFields(lease: ExecutionLease) {
  return {
    cwd: lease.cwd,
    ...(lease.bin ? { bin: lease.bin } : {}),
    ...(lease.resolvedMcp ? { resolvedMcp: lease.resolvedMcp } : {}),
    ...(lease.mcpConfigPath ? { mcpConfigPath: lease.mcpConfigPath } : {}),
    attachments: lease.attachments?.length ? lease.attachments : undefined,
  };
}

function substituteRunArgs(input: SubstituteTurn): Parameters<Engine["run"]>[0] {
  const mapped = mappedRunInput(input.lease, input.prompt, input.systemPrompt);
  return {
    prompt: mapped.prompt,
    resumeSessionId: input.substitution.resumeSessionId,
    systemPrompt: mapped.systemPrompt,
    model: input.substitution.model ?? input.substitution.engineConfig.model,
    effortLevel: input.substitution.effortLevel,
    cliFlags: input.employee?.cliFlags ?? input.cliFlags,
    skillMount: resolveEngineSkillMount(input.employee?.skills),
    ...input.mcp,
    ...leaseRunFields(input.lease),
    sessionId: input.sessionId,
    ...(input.hooks.onFallbackStream ? { onStream: input.hooks.onFallbackStream } : {}),
  };
}

async function runSubstituteTurn(input: SubstituteTurn): Promise<Awaited<ReturnType<Engine["run"]>>> {
  try {
    return await input.engine.run(substituteRunArgs(input));
  } finally {
    await settleLease(input.lease);
  }
}

async function prepareSubstituteLease(input: {
  config: RateLimitHandlerOpts["config"];
  employee: RateLimitHandlerOpts["employee"];
  substituteName: EngineName;
  substitution: SubstituteTurn["substitution"];
  sessionId: string;
  attachments: RateLimitHandlerOpts["attachments"];
}): Promise<{ lease: ExecutionLease; mcp: ReturnType<typeof resolveEngineRunMcp> }> {
  const mcp = resolveEngineRunMcp({
    config: input.config, employee: input.employee, engine: input.substituteName, sessionId: input.sessionId,
  });
  const lease = await prepareExecution(input.config.execution, {
    engineName: input.substituteName,
    ...(input.substitution.engineConfig.bin ? { engineBin: input.substitution.engineConfig.bin } : {}),
    sessionId: input.sessionId,
    ...(mcp.mcpConfigPath ? { mcpConfigPath: mcp.mcpConfigPath } : {}),
    ...(mcp.resolvedMcp ? { resolvedMcp: mcp.resolvedMcp } : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
  });
  return { lease, mcp };
}

/** Persist the substitute's thread id so future fallbacks can resume it —
 * and so the mirror stops lying about which engine the id belongs to. */
function persistSubstituteSession(
  sessionId: string,
  attemptToken: string,
  substituteName: EngineName,
  result: Awaited<ReturnType<Engine["run"]>>,
): void {
  const live = getSession(sessionId);
  if (live && result.sessionId) {
    updateSessionForAttempt(sessionId, attemptToken, nextEngineSessionFields(live, substituteName, result.sessionId));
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
  if (!substituteName || !substituteEngine) return undefined;

  const { resumeAt, until } = substitutionWindow(rateLimit.resetsAt);
  const substituteLabel = rateLimitEngineLabel(substituteName);
  await hooks.onFallbackStart?.({ resumeAt: resumeAt ?? null, until, substitute: substituteName });
  const substitution = beginEngineSubstitution({
    session, attemptToken, config, employee, substitute: substituteName, until, syncSince: new Date().toISOString(),
    lastError: limitMessage(engineLabel, substituteLabel, resumeAt),
  });
  if (!substitution) {
    await hooks.onCancelled?.();
    return { kind: "cancelled" };
  }

  const fallbackPrompt = substitutePrompt(prompt, substitution, session);
  const { lease: fallbackLease, mcp: substituteMcp } = await prepareSubstituteLease({
    config, employee, substituteName, substitution, sessionId: session.id, attachments,
  });
  const fallbackResult = await runSubstituteTurn({
    engine: substituteEngine, lease: fallbackLease, mcp: substituteMcp, substitution,
    prompt: fallbackPrompt, systemPrompt, cliFlags, employee,
    sessionId: session.id, hooks,
  });
  persistSubstituteSession(session.id, attemptToken, substituteName, fallbackResult);
  await hooks.onFallbackComplete?.(fallbackResult);
  return { kind: "fallback", result: fallbackResult };
}
