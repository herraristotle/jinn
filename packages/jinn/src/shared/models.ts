import type {
  JinnConfig,
  ModelInfo,
  ModelRegistry,
  EngineRegistryEntry,
  EngineModelsConfig,
} from "./types.js";
import { logger } from "./logger.js";
import { resolveBin } from "./resolve-bin.js";
import { discoverPiModels } from "./pi-models.js";
import { discoverOmpModels } from "./omp-models.js";
import { discoverOpenCodeModels } from "./opencode-models.js";
import {
  CLAUDE_ALIAS_IDS,
  discoverClaudeEffortLevels,
  discoverClaudeModels,
  knownClaudeModels,
  type ClaudeModelDiscovery,
} from "./claude-models.js";
import {
  discoverCodexModels,
  type CodexModelDiscovery,
} from "./codex-models.js";
import {
  discoverAntigravityModels,
  type AntigravityModelDiscovery,
} from "./antigravity-models.js";
import {
  discoverGrokModels,
  knownGrokModels,
  type GrokModelDiscovery,
} from "./grok-models.js";
import {
  discoverHermesModels,
  knownHermesModels,
  type HermesModelDiscovery,
} from "./hermes-models.js";
import {
  EFFORT_MECHANISM,
  ENGINE_NAMES,
  PTY_VIEW_ENGINE_NAMES,
  SYNTH_DEFAULTS,
  engineAvailable,
  engineBinOverride,
  fromEngineModelsConfig,
  mergeDiscoveredModels,
  mergeDiscoveredGrokModels,
  type EngineName,
} from "./models-catalog.js";

export {
  CODEX_DEFAULT_MODEL,
  ENGINE_NAMES,
  PTY_VIEW_ENGINE_NAMES,
  engineAvailable,
  engineUnavailableMessage,
  isKnownEngine,
} from "./models-catalog.js";
export type { EngineName, PtyViewEngineName } from "./models-catalog.js";

/**
 * Model + capability registry — the single source of truth for which engines and
 * models exist and what they support (effort levels, availability).
 *
 * Sources, in precedence order per engine:
 *   1. Dynamic discovery, refreshed at boot and on config reload into
 *      snapshots that the (synchronous) registry reads.
 *   2. The optional `models:` block in config.yaml.
 *   3. Synthesis from `engines.<name>.model` (back-compat default).
 *
 * `available` reflects whether the engine's binary is actually installed, so the
 * UI can hide engines you don't have.
 */


/** Snapshot of dynamically-discovered Pi models (null until first discovery). */
let discoveredPiModels: ModelInfo[] | null = null;
/** Snapshot of dynamically-discovered Claude models (null until first discovery). */
let discoveredClaudeModels: ClaudeModelDiscovery | null = null;
/** Snapshot of Claude Code's read-only `--effort` options (null until first discovery). */
let discoveredClaudeEffortLevels: string[] | null = null;
/** Snapshot of dynamically-discovered Codex models (null until first discovery). */
let discoveredCodexModels: CodexModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Antigravity models (null until first discovery). */
let discoveredAntigravityModels: AntigravityModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Grok models (null until first discovery). */
let discoveredGrokModels: GrokModelDiscovery | null = null;
/** Snapshot of dynamically-discovered Hermes models (null until first discovery). */
let discoveredHermesModels: HermesModelDiscovery | null = null;
/** Snapshot of dynamically-discovered OpenCode models (null until first discovery). */
let discoveredOpenCodeModels: ModelInfo[] | null = null;
/** Snapshot of dynamically-discovered OMP models (null until first discovery). */
let discoveredOmpModels: ModelInfo[] | null = null;

/**
 * Discover Claude's catalog through Claude Code OAuth. This is best-effort and
 * read-only; it never validates a model by starting a Claude turn.
 */
export async function refreshClaudeModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "claude")) {
    discoveredClaudeModels = null;
    discoveredClaudeEffortLevels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("claude", engineBinOverride(config, "claude"));
    discoveredClaudeEffortLevels = await discoverClaudeEffortLevels(bin);
    discoveredClaudeModels = await discoverClaudeModels({
      effortLevels: discoveredClaudeEffortLevels.length > 0 ? discoveredClaudeEffortLevels : undefined,
    });
    // Zero models means no usable OAuth token (or an empty catalog), and the
    // registry then silently falls back to the hardcoded "<Name> (Latest)"
    // labels. This has now gone unnoticed twice on a log level alone: first at
    // INFO, then for 24 days at WARN, while the gateway stayed up and every
    // Claude session failed. A log line is not a signal, so the level is only
    // half of it — `claudeCatalogIsEmpty()` below is what lets the gateway
    // announce the state to a human (gateway/background-refresh.ts).
    if (discoveredClaudeModels.models.length === 0) {
      logger.error(
        "Claude model discovery returned 0 models — no usable OAuth token; " +
          "falling back to the offline alias catalog. Run `claude login` to restore real model names.",
      );
    } else {
      logger.info(`Claude model discovery: ${discoveredClaudeModels.models.length} model(s)`);
    }
  } catch (err) {
    logger.warn(`Claude model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredClaudeModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Whether the last Claude discovery ran and came back with nothing — the state in
 * which the registry serves offline alias labels and no Claude session can start.
 *
 * `false` while discovery has not run, threw, or the engine is unconfigured: those
 * leave the snapshot `null`, and only an answered-with-zero is this condition.
 */
export function claudeCatalogIsEmpty(): boolean {
  return discoveredClaudeModels !== null && discoveredClaudeModels.models.length === 0;
}

export function setDiscoveredClaudeModelsForTest(models: ClaudeModelDiscovery | null): void {
  discoveredClaudeModels = models;
  discoveredClaudeEffortLevels = null;
  invalidateModelRegistry();
}

/** Discover Codex's model catalog (`codex debug models`) and refresh the registry. */
export async function refreshCodexModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "codex")) {
    discoveredCodexModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("codex", engineBinOverride(config, "codex"));
    discoveredCodexModels = await discoverCodexModels(bin);
    logger.info(`Codex model discovery: ${discoveredCodexModels.models.length} model(s)`);
  } catch (err) {
    logger.warn(`Codex model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredCodexModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/** Discover Antigravity's model catalog (`agy models`) and refresh the registry. */
export async function refreshAntigravityModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "antigravity")) {
    discoveredAntigravityModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("agy", engineBinOverride(config, "antigravity"));
    discoveredAntigravityModels = await discoverAntigravityModels(bin);
    logger.info(`Antigravity model discovery: ${discoveredAntigravityModels.models.length} model(s)`);
  } catch (err) {
    logger.warn(`Antigravity model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredAntigravityModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Pi's local/custom models (`pi --list-models`) and refresh the registry.
 * Async — populates a snapshot the synchronous registry reads. Never throws;
 * degrades to the config/synthesized fallback when Pi is absent or discovery fails.
 */
export async function refreshPiModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "pi")) {
    discoveredPiModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("pi", engineBinOverride(config, "pi"));
    discoveredPiModels = await discoverPiModels(bin);
    logger.info(`Pi model discovery: ${discoveredPiModels.length} local model(s)`);
  } catch (err) {
    logger.warn(`Pi model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredPiModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Grok's authenticated model list (`grok models`) and refresh the registry.
 * Never throws; until discovery succeeds the registry uses Jinn's known Grok model
 * catalog so the UI still shows the public Grok choices.
 */
export async function refreshGrokModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "grok")) {
    discoveredGrokModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("grok", engineBinOverride(config, "grok"));
    discoveredGrokModels = await discoverGrokModels(bin);
    logger.info(`Grok model discovery: ${discoveredGrokModels.models.length} model(s)`);
  } catch (err) {
    logger.warn(`Grok model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredGrokModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/**
 * Discover Hermes's available model list and refresh the registry.
 * Never throws; until discovery succeeds the registry uses Jinn's known Hermes model
 * catalog so the UI still shows the public Hermes choices.
 */
export async function refreshHermesModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "hermes")) {
    discoveredHermesModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("hermes", engineBinOverride(config, "hermes"));
    discoveredHermesModels = await discoverHermesModels(bin);
    logger.info(`Hermes model discovery: ${discoveredHermesModels.models.length} model(s)`);
  } catch (err) {
    logger.warn(`Hermes model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredHermesModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/** Discover OpenCode v2's model list and refresh the registry. Never throws. */
export async function refreshOpenCodeModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "opencode")) {
    discoveredOpenCodeModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("opencode", engineBinOverride(config, "opencode"));
    discoveredOpenCodeModels = await discoverOpenCodeModels(bin);
    logger.info(`OpenCode model discovery: ${discoveredOpenCodeModels.length} model(s)`);
  } catch (err) {
    logger.warn(`OpenCode model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredOpenCodeModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

/** Discover OMP's model list (`omp models --json`) and refresh the registry. Never throws. */
export async function refreshOmpModels(config: JinnConfig): Promise<void> {
  if (!engineAvailable(config, "omp")) {
    discoveredOmpModels = null;
    invalidateModelRegistry();
    return;
  }
  try {
    const bin = resolveBin("omp", engineBinOverride(config, "omp"));
    discoveredOmpModels = await discoverOmpModels(bin);
    logger.info(`OMP model discovery: ${discoveredOmpModels.length} model(s)`);
  } catch (err) {
    logger.warn(`OMP model discovery failed: ${err instanceof Error ? err.message : err}`);
    discoveredOmpModels = null;
  } finally {
    invalidateModelRegistry();
  }
}

let cached: ModelRegistry | null = null;

/** Clear the cached registry. Call on config reload / PUT /api/config. */
export function invalidateModelRegistry(): void {
  cached = null;
}

/** Resolve the registry (cached). Pass the current config; cache is keyed by
 *  invalidation, not by config identity — call invalidateModelRegistry() to refresh. */
export function getModelRegistry(config: JinnConfig): ModelRegistry {
  if (!cached) cached = buildRegistry(config);
  return cached;
}

/**
 * Valid effort levels for a session's engine+model, from the registry.
 * Returns [] when the engine/model doesn't support effort (e.g. antigravity) or
 * the engine is unknown. `modelId` defaults to the engine's default model.
 */
export function effortLevelsForModel(config: JinnConfig, engine: string, modelId?: string): string[] {
  const entry = getModelRegistry(config)[engine];
  if (!entry) return [];
  const model =
    (modelId ? entry.models.find((m) => m.id === modelId) : undefined) ??
    entry.models.find((m) => m.id === entry.defaultModel) ??
    entry.models[0];
  return model?.supportsEffort ? model.effortLevels : [];
}

/** One engine's registry entry. Dynamic engine model discovery overrides
 *  both the config block and synthesis. */
function buildEngineEntry(
  name: EngineName,
  config: JinnConfig,
  block: JinnConfig["models"],
  synthesized: ModelRegistry,
): EngineRegistryEntry {
  const available = engineAvailable(config, name);
  if (name === "claude") return buildClaudeEntry(config, block?.claude, synthesized[name], available);
  if (name === "codex") return buildCodexEntry(config, block?.codex, synthesized[name], available);
  if (name === "antigravity") return buildAntigravityEntry(config, block?.antigravity, synthesized[name], available);
  if (name === "pi") return buildPiEntry(config, block?.pi, synthesized[name], available);
  if (name === "grok") return buildGrokEntry(config, block?.grok, synthesized[name], available);
  if (name === "hermes") return buildHermesEntry(config, block?.hermes, synthesized[name], available);
  if (name === "opencode" || name === "omp") {
    return buildDiscoveredEntry({
      name,
      config,
      engineBlock: block?.[name],
      synthEntry: synthesized[name],
      available,
      discovered: name === "opencode" ? discoveredOpenCodeModels : discoveredOmpModels,
      effortMechanism: name === "opencode" ? "none" : "pi-flag",
    });
  }
  const engineBlock = block?.[name];
  // Engine omitted from the block → keep the synthesized entry.
  return engineBlock
    ? fromEngineModelsConfig(name, engineBlock, available)
    : synthesized[name];
}

/** Build the registry without touching the cache (used by getModelRegistry + tests). */
export function buildRegistry(config: JinnConfig): ModelRegistry {
  const synthesized = synthesizeFromEngineConfig(config);
  const registry: ModelRegistry = {};
  for (const name of ENGINE_NAMES) {
    registry[name] = buildEngineEntry(name, config, config.models, synthesized);
  }
  return Object.fromEntries(ENGINE_NAMES.map((n) => [n, { ...registry[n], supportsPty: (PTY_VIEW_ENGINE_NAMES as readonly string[]).includes(n) }])) as ModelRegistry;
}

/**
 * Mark the picker's featured set. Featured models show by default in the UI
 * before the "More models…" expansion; the rest stay one click away. Only ids
 * that actually exist in `models` are featured; `matched`/`unmatched` let the
 * caller detect a misconfigured override. Order/membership of `models` is
 * untouched — only the `featured` flag is set on matches.
 */
function applyFeatured(
  models: ModelInfo[],
  featuredIds: readonly string[],
): { models: ModelInfo[]; matched: string[]; unmatched: string[] } {
  const known = new Set(models.map((m) => m.id));
  const matched = featuredIds.filter((id) => known.has(id));
  const unmatched = featuredIds.filter((id) => !known.has(id));
  if (matched.length === 0) return { models, matched, unmatched };
  const featured = new Set(matched);
  return {
    models: models.map((m) => (featured.has(m.id) ? { ...m, featured: true } : m)),
    matched,
    unmatched,
  };
}

/**
 * Resolve the featured set for the claude picker, distinguishing three cases of
 * `engines.claude.featuredModels`:
 *   - absent      → default to the three latest alias families.
 *   - explicit [] → nothing featured (deliberate "long picker" opt-out).
 *   - nonempty    → feature the matching ids; warn about typos, and if NONE match
 *                   fall back to the default set so a stale override can't silently
 *                   regress the picker to the full 10+ model list.
 */
function resolveClaudeFeatured(merged: ModelInfo[], configured: string[] | undefined): ModelInfo[] {
  const defaults = [...CLAUDE_ALIAS_IDS];
  if (configured === undefined) return applyFeatured(merged, defaults).models;
  if (configured.length === 0) return merged;

  const res = applyFeatured(merged, configured);
  if (res.matched.length === 0) {
    logger.warn(
      `engines.claude.featuredModels matched no known models (${configured.join(", ")}); ` +
        `falling back to the default featured set (${defaults.join(", ")}).`,
    );
    return applyFeatured(merged, defaults).models;
  }
  if (res.unmatched.length > 0) {
    logger.warn(`engines.claude.featuredModels: ignoring unknown model id(s): ${res.unmatched.join(", ")}`);
  }
  return res.models;
}

/** Claude registry entry: discovered aliases/catalog > config additions > alias fallback. */
function buildClaudeEntry(
  config: JinnConfig,
  claudeBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.claude?.model;
  const discovered = discoveredClaudeModels?.models.length ? discoveredClaudeModels : null;
  const base = discovered ?? knownClaudeModels(pinned, discoveredClaudeEffortLevels ?? undefined);
  const merged = mergeDiscoveredModels(base.models, claudeBlock, { configuredOverridesDiscovered: false });
  const models = resolveClaudeFeatured(merged, config.engines.claude?.featuredModels);
  const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
  const defaultModel = valid(pinned) ?? valid(claudeBlock?.default) ?? valid(base.defaultModel) ?? models[0]?.id ?? synthEntry.defaultModel;
  return { name: "claude", available, defaultModel, effortMechanism: "claude-flag", models };
}

/** Codex registry entry: discovered catalog > config block > synthesized. */
function buildCodexEntry(
  config: JinnConfig,
  codexBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredCodexModels && discoveredCodexModels.models.length > 0) {
    const models = mergeDiscoveredModels(discoveredCodexModels.models, codexBlock, { configuredOverridesDiscovered: true });
    const pinned = config.engines.codex?.model;
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(codexBlock?.default) ?? valid(discoveredCodexModels.defaultModel) ?? models[0].id;
    return { name: "codex", available, defaultModel, effortMechanism: "codex-config", models };
  }
  if (codexBlock) return fromEngineModelsConfig("codex", codexBlock, available, config.engines.codex?.model);
  return { ...synthEntry, available };
}

/** Antigravity registry entry: discovered catalog > config block > synthesized. */
function buildAntigravityEntry(
  config: JinnConfig,
  antigravityBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredAntigravityModels && discoveredAntigravityModels.models.length > 0) {
    const models = mergeDiscoveredModels(discoveredAntigravityModels.models, antigravityBlock, { configuredOverridesDiscovered: true });
    const pinned = config.engines.antigravity?.model;
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(antigravityBlock?.default) ?? valid(discoveredAntigravityModels.defaultModel) ?? models[0].id;
    return { name: "antigravity", available, defaultModel, effortMechanism: "none", models };
  }
  if (antigravityBlock) return fromEngineModelsConfig("antigravity", antigravityBlock, available, config.engines.antigravity?.model);
  return { ...synthEntry, available };
}

/** Grok registry entry: discovered models > config `models.grok` block > known catalog. */
function buildGrokEntry(
  config: JinnConfig,
  grokBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredGrokModels && discoveredGrokModels.models.length > 0) {
    const models = mergeDiscoveredGrokModels(discoveredGrokModels.models, grokBlock);
    const pinned = config.engines.grok?.model;
    const configuredDefault = grokBlock?.default;
    const discoveredDefault = discoveredGrokModels.defaultModel;
    const validDefault = (id: string | undefined) => id && models.some((m) => m.id === id) ? id : undefined;
    const defaultModel =
      validDefault(pinned) ??
      validDefault(configuredDefault) ??
      validDefault(discoveredDefault) ??
      models[0].id;
    return { name: "grok", available, defaultModel, effortMechanism: "grok-flag", models };
  }
  if (grokBlock) return fromEngineModelsConfig("grok", grokBlock, available, config.engines.grok?.model);

  const known = knownGrokModels(config.engines.grok?.model);
  const defaultModel = known.defaultModel || synthEntry.defaultModel;
  return {
    name: "grok",
    available,
    defaultModel,
    effortMechanism: "grok-flag",
    models: known.models,
  };
}

/** Hermes registry entry: discovered models > config `models.hermes` block > known catalog. */
function buildHermesEntry(
  config: JinnConfig,
  hermesBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  const pinned = config.engines.hermes?.model;
  if (discoveredHermesModels && discoveredHermesModels.models.length > 0) {
    const models = discoveredHermesModels.models;
    const valid = (id?: string) => (id && models.some((m) => m.id === id) ? id : undefined);
    const defaultModel = valid(pinned) ?? valid(discoveredHermesModels.defaultModel) ?? models[0].id;
    return { name: "hermes", available, defaultModel, effortMechanism: "none", models };
  }
  if (hermesBlock) return fromEngineModelsConfig("hermes", hermesBlock, available, pinned);
  const known = knownHermesModels(pinned);
  return { name: "hermes", available, defaultModel: known.defaultModel || synthEntry.defaultModel, effortMechanism: "none", models: known.models };
}

/** The seven facts `buildDiscoveredEntry` weighs, assembled by the caller. */
interface DiscoveredEntryInput {
  name: EngineName;
  config: JinnConfig;
  engineBlock: EngineModelsConfig | undefined;
  synthEntry: EngineRegistryEntry;
  available: boolean;
  discovered: ModelInfo[] | null;
  effortMechanism: EngineRegistryEntry["effortMechanism"];
}

/** Registry entry for an engine whose discovery returns a plain model list. */
function buildDiscoveredEntry({
  name,
  config,
  engineBlock,
  synthEntry,
  available,
  discovered,
  effortMechanism,
}: DiscoveredEntryInput): EngineRegistryEntry {
  const pinned = (config.engines as unknown as Record<string, { model?: string } | undefined>)[name]?.model;
  if (discovered && discovered.length > 0) {
    let models = discovered;
    if (pinned && !models.some((m) => m.id === pinned)) {
      models = [{ id: pinned, label: pinned, supportsEffort: false, effortLevels: [] }, ...models];
    }
    return { name, available, defaultModel: pinned || models[0].id, effortMechanism, models };
  }
  if (engineBlock) return fromEngineModelsConfig(name, engineBlock, available, pinned);
  return { ...synthEntry, available };
}

/** Pi registry entry: discovered models > config `models.pi` block > synthesized. */
function buildPiEntry(
  config: JinnConfig,
  piBlock: EngineModelsConfig | undefined,
  synthEntry: EngineRegistryEntry,
  available: boolean,
): EngineRegistryEntry {
  if (discoveredPiModels && discoveredPiModels.length > 0) {
    let models = discoveredPiModels;
    const pinned = config.engines.pi?.model;
    if (pinned && !models.some((m) => m.id === pinned)) {
      models = [{
        id: pinned,
        label: pinned,
        supportsEffort: false,
        effortLevels: [],
      }, ...models];
    }
    const defaultModel = pinned || models[0].id;
    return { name: "pi", available, defaultModel, effortMechanism: "pi-flag", models };
  }
  if (piBlock) return fromEngineModelsConfig("pi", piBlock, available, config.engines.pi?.model);
  return { ...synthEntry, available };
}

/** Backward-compat: synthesize a minimal registry from engines.<name>.model. */
export function synthesizeFromEngineConfig(config: JinnConfig): ModelRegistry {
  const registry: ModelRegistry = {};
  for (const name of ENGINE_NAMES) {
    const defaults = SYNTH_DEFAULTS[name];
    const engineCfg = (config.engines as unknown as Record<string, { model?: string } | undefined>)[name];
    const modelId = engineCfg?.model || defaults.fallbackModel;
    if (name === "claude") {
      const known = knownClaudeModels(modelId);
      registry[name] = {
        name,
        available: engineAvailable(config, name),
        defaultModel: known.defaultModel || modelId,
        effortMechanism: EFFORT_MECHANISM[name],
        models: known.models,
      };
      continue;
    }
    if (name === "grok") {
      const known = knownGrokModels(modelId);
      registry[name] = {
        name,
        available: engineAvailable(config, name),
        defaultModel: known.defaultModel || modelId,
        effortMechanism: EFFORT_MECHANISM[name],
        models: known.models,
      };
      continue;
    }
    const model: ModelInfo = {
      id: modelId,
      label: modelId,
      supportsEffort: defaults.supportsEffort,
      effortLevels: defaults.supportsEffort ? [...defaults.effortLevels] : [],
    };
    registry[name] = {
      name,
      available: engineAvailable(config, name),
      defaultModel: modelId,
      effortMechanism: EFFORT_MECHANISM[name],
      models: [model],
    };
  }
  return registry;
}

