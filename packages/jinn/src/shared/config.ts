import fs from "node:fs";
import yaml from "js-yaml";
import { CONFIG_PATH } from "./paths.js";
import { applyLegacyFallbackMigration, validateEngineFallbackChains, validateEngineFallbackModelMaps } from "./engine-fallback.js";
import type { JinnConfig } from "./types.js";
import { todoRecoveryProblems } from "./todo-recovery-config.js";
import { validateExecution } from "./config-execution.js";
import { validateSessionTurnLimits } from "./config-turns.js";
import { applyGatewayEnvOverrides, withoutGatewayEnvValues } from "./config-gateway.js";

export { DEFAULT_MAX_CONCURRENT_TURNS, DEFAULT_MAX_CONCURRENT_TURNS_PER_EMPLOYEE, DEFAULT_TURN_TIMEOUT_MS, resolveTurnLimits } from "./config-turns.js";
export type { TurnLimits } from "./config-turns.js";
export { gatewayEnvOverrides, applyGatewayEnvOverrides, gatewayFileBinding, withoutGatewayEnvValues } from "./config-gateway.js";
export type { GatewayBinding } from "./config-gateway.js";

type ClaudeEngineConfig = JinnConfig["engines"]["claude"];

export function normalizeClaudeEngineConfig(raw: ClaudeEngineConfig): Required<Pick<ClaudeEngineConfig, "maxLivePtys">> & ClaudeEngineConfig {
  return {
    ...raw,
    maxLivePtys: raw.maxLivePtys ?? 8,
  };
}

/**
 * Shape validation for a config.yaml document, on the way in at startup and on
 * the way out of PUT /api/config. Returns a list of problems (empty = valid).
 * Near-minimal: the fields whose absence/wrong type would crash the gateway at
 * startup, plus the engine fallback chains — a chain naming an engine that does
 * not exist would otherwise fail silently, by never firing. Everything else is
 * left to downstream defaults. On the write path that line is exactly right — it
 * accepts everything the loader accepts, and nothing that would leave the
 * operator with a config.yaml the gateway can no longer boot from.
 */
export function validateConfigShape(config: unknown): string[] {
  if (config === null || config === undefined) {
    return ["file is empty or parsed to null — expected a YAML mapping"];
  }
  if (typeof config !== "object" || Array.isArray(config)) {
    return [`expected a YAML mapping, got ${Array.isArray(config) ? "an array" : typeof config}`];
  }

  const problems: string[] = [];
  const c = config as Record<string, any>;

  if (c.gateway !== undefined) {
    if (typeof c.gateway !== "object" || c.gateway === null || Array.isArray(c.gateway)) {
      problems.push("gateway must be a mapping");
    } else {
      if (c.gateway.port !== undefined && typeof c.gateway.port !== "number") {
        problems.push(`gateway.port must be a number (got ${typeof c.gateway.port})`);
      }
      if (c.gateway.host !== undefined && typeof c.gateway.host !== "string") {
        problems.push(`gateway.host must be a string (got ${typeof c.gateway.host})`);
      }
      if (c.gateway.notesEnabled !== undefined && typeof c.gateway.notesEnabled !== "boolean") {
        problems.push(`gateway.notesEnabled must be a boolean (got ${typeof c.gateway.notesEnabled})`);
      }
      if (c.gateway.allowFileCustomPaths !== undefined && typeof c.gateway.allowFileCustomPaths !== "boolean") {
        problems.push(`gateway.allowFileCustomPaths must be a boolean (got ${typeof c.gateway.allowFileCustomPaths})`);
      }
      if (c.gateway.allowFileOpen !== undefined && typeof c.gateway.allowFileOpen !== "boolean") {
        problems.push(`gateway.allowFileOpen must be a boolean (got ${typeof c.gateway.allowFileOpen})`);
      }
      if (c.gateway.authRequired !== undefined && typeof c.gateway.authRequired !== "boolean") {
        problems.push(`gateway.authRequired must be a boolean (got ${typeof c.gateway.authRequired})`);
      }
      if (c.gateway.authDisabled !== undefined && typeof c.gateway.authDisabled !== "boolean") {
        problems.push(`gateway.authDisabled must be a boolean (got ${typeof c.gateway.authDisabled})`);
      }
      if (c.gateway.insecureAllowUnauthenticatedNetwork !== undefined && typeof c.gateway.insecureAllowUnauthenticatedNetwork !== "boolean") {
        problems.push(`gateway.insecureAllowUnauthenticatedNetwork must be a boolean (got ${typeof c.gateway.insecureAllowUnauthenticatedNetwork})`);
      }
      if (c.gateway.resumeInterruptedSessions !== undefined && typeof c.gateway.resumeInterruptedSessions !== "boolean") {
        problems.push(`gateway.resumeInterruptedSessions must be a boolean (got ${typeof c.gateway.resumeInterruptedSessions})`);
      }
      problems.push(...todoRecoveryProblems(c.gateway.todoRecovery));
    }
  }

  if (typeof c.engines !== "object" || c.engines === null || Array.isArray(c.engines)) {
    problems.push("engines must be a mapping with at least an engines.claude entry");
  } else {
    if (c.engines.default !== undefined && typeof c.engines.default !== "string") {
      problems.push("engines.default must be a string");
    }
    if (typeof c.engines.claude !== "object" || c.engines.claude === null || Array.isArray(c.engines.claude)) {
      problems.push("engines.claude must be a mapping");
    }
    problems.push(...validateEngineFallbackChains(c.engines));
    problems.push(...validateEngineFallbackModelMaps(c.engines));
  }

  problems.push(...validateRealtime(c.realtime));
  problems.push(...validateSessionTurnLimits(c.sessions));
  // The old `sandbox` block selected a bubblewrap-only mode. Ignoring it would
  // silently run a configured-sandboxed instance unsandboxed; require the new
  // `execution` block instead.
  if (c.sandbox !== undefined) {
    problems.push("sandbox is no longer supported; replace it with an execution block (see docs/execution-sandbox.md)");
  }
  problems.push(...validateExecution(c.execution));

  return problems;
}

/** The two `realtime` fields with a closed set of values. Everything else in the
 *  block is a free string the provider itself refuses if it is wrong. */
const REALTIME_NOISE_REDUCTION = ["near_field", "far_field"];
/** The bare strings `RealtimeTurnDetection` accepts. `semantic_vad` is not one
 *  of them: it is only valid as `{ type: semantic_vad }`, because it carries an
 *  eagerness. The message below says so rather than leaving the operator to
 *  discover it when a session fails to open. */
const REALTIME_TURN_DETECTION_NAMES = ["server_vad", "none"];
const REALTIME_TURN_DETECTION_TYPES = ["server_vad", "semantic_vad"];

/**
 * Shape-check the `realtime` block.
 *
 * A bad value here does not fail until a voice session is opened — which is a
 * billed call — so it is caught at the same boundary as every other config
 * mistake, in the same words. `turnDetection` is either one of the shorthand
 * names or a tuned mapping, which is what `RealtimeTurnDetection` says.
 */
function validateRealtime(realtime: unknown): string[] {
  if (realtime === undefined) return [];
  if (typeof realtime !== "object" || realtime === null || Array.isArray(realtime)) {
    return ["realtime must be a mapping"];
  }
  const problems: string[] = [];
  const r = realtime as Record<string, unknown>;

  for (const key of ["provider", "model", "apiKey", "voice"]) {
    if (r[key] !== undefined && typeof r[key] !== "string") {
      problems.push(`realtime.${key} must be a string (got ${typeof r[key]})`);
    }
  }

  if (r.noiseReduction !== undefined && !REALTIME_NOISE_REDUCTION.includes(r.noiseReduction as string)) {
    problems.push(
      `realtime.noiseReduction must be one of: ${REALTIME_NOISE_REDUCTION.join(", ")} (got ${JSON.stringify(r.noiseReduction)})`,
    );
  }

  problems.push(...validateTurnDetection(r.turnDetection));

  return problems;
}

function validateTurnDetection(turn: unknown): string[] {
  if (turn === undefined) return [];
  const named = `one of: ${REALTIME_TURN_DETECTION_NAMES.join(", ")}, or a mapping with type: ${REALTIME_TURN_DETECTION_TYPES.join(" | ")}`;
  if (typeof turn === "string") {
    if (REALTIME_TURN_DETECTION_NAMES.includes(turn)) return [];
    return [`realtime.turnDetection must be ${named} (got ${JSON.stringify(turn)})`];
  }
  if (typeof turn !== "object" || turn === null || Array.isArray(turn)) {
    return [`realtime.turnDetection must be ${named} (got ${Array.isArray(turn) ? "an array" : typeof turn})`];
  }
  const type = (turn as Record<string, unknown>).type;
  if (typeof type === "string" && REALTIME_TURN_DETECTION_TYPES.includes(type)) return [];
  return [`realtime.turnDetection.type must be one of: ${REALTIME_TURN_DETECTION_TYPES.join(", ")} (got ${JSON.stringify(type)})`];
}

export function loadConfig(): JinnConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `Jinn config not found at ${CONFIG_PATH}. Run "jinn setup" first.`
    );
  }
  const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new Error(`Invalid YAML in ${CONFIG_PATH}: ${(err as Error).message}`);
  }
  const problems = validateConfigShape(parsed);
  if (problems.length > 0) {
    throw new Error(
      `Invalid config at ${CONFIG_PATH}:\n  - ${problems.join("\n  - ")}`
    );
  }
  const config = parsed as JinnConfig;
  config.engines.claude = normalizeClaudeEngineConfig(config.engines.claude);
  applyLegacyFallbackMigration(config);
  applyGatewayEnvOverrides(config);
  return config;
}

/**
 * The top-level keys a config write may carry. A key `JinnConfig` declares but this
 * omits cannot be saved back, so alignment is the compiler's job: `Record<keyof
 * JinnConfig, true>` fails the build both ways, on a missing key and an excess one.
 */
const CONFIG_TOP_LEVEL_KEY_SET: Record<keyof JinnConfig, true> = {
  jinn: true, gateway: true, engines: true, models: true, connectors: true,
  logging: true, mcp: true, plugins: true, budgets: true, sessions: true,
  cron: true, notifications: true, workflows: true, portal: true, context: true,
  stt: true, talk: true, realtime: true, execution: true,
};
export const CONFIG_TOP_LEVEL_KEYS = Object.keys(CONFIG_TOP_LEVEL_KEY_SET);

/**
 * Atomically persist a config object to config.yaml. The live gateway
 * hot-reloads config.yaml via a file watcher, so a torn write would be
 * consumed mid-write — write to a tmp file in the same directory, then rename.
 * `dumpOptions` is forwarded to yaml.dump so call sites keep their formatting.
 *
 * Every writer passes through withoutGatewayEnvValues here rather than remembering to
 * call it: the leak it prevents was found in two handlers and missed in a third.
 */
export function saveConfigAtomic(config: unknown, dumpOptions?: yaml.DumpOptions): void {
  const tmpPath = `${CONFIG_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, yaml.dump(withoutGatewayEnvValues(config), dumpOptions), {
    encoding: "utf-8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, CONFIG_PATH);
  fs.chmodSync(CONFIG_PATH, 0o600);
}
