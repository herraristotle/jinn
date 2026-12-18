import type {
  JinnConfig,
  ModelInfo,
  EffortMechanism,
  EngineModelsConfig,
  EngineRegistryEntry,
} from "./types.js";
import { isInstalled } from "./resolve-bin.js";
import { GROK_EFFORT_LEVELS } from "./grok-models.js";
import { HERMES_EFFORT_LEVELS } from "./hermes-models.js";

/** Engines registered in this build (mirrors server.ts engine map). */
export const ENGINE_NAMES = ["claude", "codex", "antigravity", "grok", "pi", "hermes", "opencode", "omp"] as const;
export type EngineName = (typeof ENGINE_NAMES)[number];
export const PTY_VIEW_ENGINE_NAMES = ["claude", "codex", "antigravity", "grok", "hermes"] as const; // engines with a /ws/pty view
export type PtyViewEngineName = (typeof PTY_VIEW_ENGINE_NAMES)[number];

/** Binary name probed for each engine's availability (override via engines.<name>.bin). */
const ENGINE_BIN: Record<EngineName, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
  grok: "grok",
  pi: "pi",
  hermes: "hermes",
  opencode: "opencode",
  omp: "omp",
};

export const EFFORT_MECHANISM: Record<EngineName, EffortMechanism> = {
  claude: "claude-flag",
  codex: "codex-config",
  antigravity: "none",
  grok: "grok-flag",
  pi: "pi-flag",
  hermes: "none",
  opencode: "none",
  omp: "pi-flag",
};

export const CODEX_DEFAULT_MODEL = "gpt-5.5";

/** Conservative per-engine defaults used when synthesizing (no `models:` block). */
export const SYNTH_DEFAULTS: Record<EngineName, { supportsEffort: boolean; effortLevels: string[]; fallbackModel: string }> = {
  claude: { supportsEffort: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], fallbackModel: "opus" },
  codex: { supportsEffort: true, effortLevels: ["low", "medium", "high", "xhigh"], fallbackModel: CODEX_DEFAULT_MODEL },
  antigravity: { supportsEffort: false, effortLevels: [], fallbackModel: "Gemini 3.5 Flash (Medium)" },
  grok: { supportsEffort: true, effortLevels: GROK_EFFORT_LEVELS, fallbackModel: "grok-build" },
  // Placeholder shown only in the brief window before pi discovery completes; the
  // provider/id form keeps it well-typed for the engine's split.
  pi: { supportsEffort: false, effortLevels: [], fallbackModel: "ollama/gemma4:12b" },
  hermes: { supportsEffort: false, effortLevels: HERMES_EFFORT_LEVELS, fallbackModel: "openai-codex:gpt-5.5" },
  opencode: { supportsEffort: false, effortLevels: [], fallbackModel: "opencode/big-pickle" },
  omp: { supportsEffort: true, effortLevels: ["minimal", "low", "medium", "high", "xhigh"], fallbackModel: "local/big-pickle" },
};

/** Optional per-engine `bin` override from config. */
export function engineBinOverride(config: JinnConfig, name: EngineName): string | undefined {
  return (config.engines as unknown as Record<string, { bin?: string } | undefined>)[name]?.bin;
}

/** PATH probing is the expensive part of building the registry on a WSL/network
 *  PATH; a burst of registry rebuilds must not re-stat every directory per engine.
 *  A short TTL still notices a CLI installed while the gateway is running, and
 *  the six-hour model refresh is far outside it. */
const availabilityCache = new Map<string, { at: number; available: boolean }>();
const AVAILABILITY_TTL_MS = 30_000;

/** Whether an engine's binary is installed (gates UI visibility). */
export function engineAvailable(config: JinnConfig, name: EngineName): boolean {
  const bin = ENGINE_BIN[name];
  // Unknown engine name (e.g. a typo in config.sessions.fallbackEngine) → not available.
  if (!bin) return false;
  const override = engineBinOverride(config, name);
  const key = `${bin}\0${override ?? ""}`;
  const cached = availabilityCache.get(key);
  const now = Date.now();
  if (cached && now - cached.at < AVAILABILITY_TTL_MS) return cached.available;
  const available = isInstalled(bin, override);
  availabilityCache.set(key, { at: now, available });
  return available;
}

/** Type guard: is `name` one of the known engines? */
export function isKnownEngine(name: string): name is EngineName {
  return (ENGINE_NAMES as readonly string[]).includes(name);
}

/** Install hint per engine, surfaced when a missing CLI blocks a session. */
const ENGINE_INSTALL_HINT: Record<EngineName, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  antigravity: "install the Antigravity CLI (agy)",
  grok: "npm install -g @xai-official/grok, then run grok once to authenticate",
  pi: "install the Pi CLI",
  hermes: "install the Hermes CLI: curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
  opencode: "install OpenCode v2: curl -fsSL https://opencode.ai/install | bash",
  omp: "install oh-my-pi: curl -fsSL https://raw.githubusercontent.com/can1357/oh-my-pi/main/install.sh | bash",
};

/** Actionable error message for a session blocked by a missing engine binary. */
export function engineUnavailableMessage(config: JinnConfig, name: EngineName): string {
  const bin = engineBinOverride(config, name) || ENGINE_BIN[name];
  return `Engine "${name}" is not available — the "${bin}" CLI was not found on your PATH. Install it (${ENGINE_INSTALL_HINT[name]}) or set engines.${name}.bin in config.yaml to its full path, then retry.`;
}

export function mergeDiscoveredModels(
  discovered: ModelInfo[],
  block: EngineModelsConfig | undefined,
  opts: { configuredOverridesDiscovered: boolean },
): ModelInfo[] {
  if (!block) return discovered;

  const configured = new Map(block.models.map((m) => [m.id, m]));
  const hidden = new Set(block.hidden ?? []);
  const seen = new Set<string>();
  const merged = discovered.filter((model) => !hidden.has(model.id)).map((model) => {
    seen.add(model.id);
    const configuredModel = configured.get(model.id);
    if (!configuredModel) return model;
    if (!opts.configuredOverridesDiscovered) {
      // Discovery stays authoritative for label/effort (a stale configured label
      // must not mask the live one). A contextWindow is different: it is purely
      // additive when the entry has none. The offline Claude alias fallback ships
      // without one, so without this the operator's configured window was dropped
      // and the engine menu lost its context meter entirely whenever discovery
      // failed. Fill the gap; never overwrite a discovered value.
      if (typeof model.contextWindow !== "number" && typeof configuredModel.contextWindow === "number") {
        return { ...model, contextWindow: configuredModel.contextWindow };
      }
      return model;
    }

    const supportsEffort = configuredModel.supportsEffort ?? model.supportsEffort;
    return {
      id: model.id,
      label: configuredModel.label || model.label,
      supportsEffort,
      effortLevels: supportsEffort ? (configuredModel.effortLevels ?? model.effortLevels) : [],
      ...contextWindowFields(configuredModel, model),
    };
  });

  for (const configuredModel of block.models) {
    if (hidden.has(configuredModel.id)) continue;
    if (!seen.has(configuredModel.id)) merged.push(modelInfoFromConfigEntry(configuredModel));
  }
  return merged;
}

function modelInfoFromConfigEntry(m: EngineModelsConfig["models"][number]): ModelInfo {
  const supportsEffort = m.supportsEffort ?? false;
  return {
    id: m.id,
    label: m.label || m.id,
    supportsEffort,
    effortLevels: supportsEffort ? (m.effortLevels ?? []) : [],
    ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
  };
}

/** A configured contextWindow fills a window discovery left empty; it never
 *  overwrites one discovery reported. */
function contextWindowFields(
  configured: EngineModelsConfig["models"][number],
  discovered: ModelInfo,
): { contextWindow?: number } {
  if (typeof configured.contextWindow === "number") return { contextWindow: configured.contextWindow };
  if (typeof discovered.contextWindow === "number") return { contextWindow: discovered.contextWindow };
  return {};
}

export function fromEngineModelsConfig(
  name: EngineName,
  block: EngineModelsConfig,
  available: boolean,
  pinnedModel?: string,
): EngineRegistryEntry {
  const hidden = new Set(block.hidden ?? []);
  const models: ModelInfo[] = (block.models ?? []).filter((m) => !hidden.has(m.id)).map((m) => {
    return modelInfoFromConfigEntry(m);
  });
  const validDefault = (id: string | undefined) => id && models.some((m) => m.id === id) ? id : undefined;
  const defaultModel = validDefault(pinnedModel) ?? validDefault(block.default) ?? models[0]?.id ?? SYNTH_DEFAULTS[name].fallbackModel;
  return {
    name,
    available,
    defaultModel,
    effortMechanism: block.effortMechanism ?? EFFORT_MECHANISM[name],
    models,
  };
}

export function mergeDiscoveredGrokModels(discovered: ModelInfo[], block: EngineModelsConfig | undefined): ModelInfo[] {
  if (!block) return discovered;

  const configured = new Map(block.models.map((m) => [m.id, m]));
  const hidden = new Set(block.hidden ?? []);
  const seen = new Set<string>();
  const merged = discovered.filter((model) => !hidden.has(model.id)).map((model) => {
    seen.add(model.id);
    const configuredModel = configured.get(model.id);
    if (!configuredModel) return model;

    const supportsEffort = configuredModel.supportsEffort ?? model.supportsEffort;
    return {
      id: model.id,
      label: configuredModel.label || model.label,
      supportsEffort,
      effortLevels: supportsEffort ? (configuredModel.effortLevels ?? model.effortLevels) : [],
      ...contextWindowFields(configuredModel, model),
    };
  });

  for (const configuredModel of block.models) {
    if (hidden.has(configuredModel.id)) continue;
    if (!seen.has(configuredModel.id)) merged.push(modelInfoFromConfigEntry(configuredModel));
  }

  return merged;
}
