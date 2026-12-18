import type { EngineCapabilities, EngineConfigField } from "../engines/registry.js";

/**
 * Model + capability registry.
 *
 * The resolved registry (see shared/models.ts) is the single source of truth for
 * which engines/models exist and what they support. A NEW model shipping is a
 * config edit (`models:` block in config.yaml), zero code change. When the block
 * is absent, the registry is synthesized from `engines.<name>.model` so existing
 * configs keep working.
 */

/** How an engine conveys reasoning-effort to its CLI. */
export type EffortMechanism = "claude-flag" | "codex-config" | "grok-flag" | "pi-flag" | "none";

/** A single model and its capabilities, as exposed to the UI / validation. */
export interface ModelInfo {
  id: string;
  label: string;
  supportsEffort: boolean;
  /** Valid effort levels for THIS model (empty when supportsEffort is false). */
  effortLevels: string[];
  /** Context window size in tokens (for the UI context meter). Omit if unknown. */
  contextWindow?: number;
  /** Model is in the engine's featured set — shown by default in the picker
   *  before the "More models…" expansion. Config-driven (engines.<name>.featuredModels). */
  featured?: boolean;
}

/** Resolved per-engine registry entry. */
export interface EngineRegistryEntry {
  name: string;
  /** Operator-facing name, stamped from the engine adapter registry. */
  label?: string;
  /** Engine is registered/usable in this build. */
  available: boolean;
  /** Default model id for new sessions on this engine. */
  defaultModel: string;
  effortMechanism: EffortMechanism;
  models: ModelInfo[];
  supportsPty?: boolean; // interactive PTY/CLI view (`/ws/pty`) — stamped by buildRegistry
  /** The `engines.<name>` keys this engine exposes, so a client renders its
   *  settings form from data rather than a per-engine component. */
  configFields?: readonly EngineConfigField[];
  capabilities?: EngineCapabilities;
}

/** Resolved registry, keyed by engine name. */
export type ModelRegistry = Record<string, EngineRegistryEntry>;

// --- config.yaml `models:` block shapes (all fields optional/forgiving) ---

export interface ModelConfigEntry {
  id: string;
  label?: string;
  supportsEffort?: boolean;
  effortLevels?: string[];
  contextWindow?: number;
}

export interface EngineModelsConfig {
  /** Default model id; falls back to the first listed model. */
  default?: string;
  effortMechanism?: EffortMechanism;
  /** Model ids hidden from the resolved registry while discovery stays active. */
  hidden?: string[];
  models: ModelConfigEntry[];
}

/** `models:` block keyed by engine name (claude | codex | antigravity | grok | pi). */
export type ModelsConfig = Record<string, EngineModelsConfig>;
