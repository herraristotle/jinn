// The `/api/engines` registry, apart from the client that fetches it: adding a
// field here should not mean touching the file every other call lives in.
// Re-exported from `lib/api` so the existing importers are unchanged.

export interface ModelInfo {
  id: string;
  label: string;
  supportsEffort: boolean;
  effortLevels: string[];
  contextWindow?: number;
  /** Model is in the engine's featured set — shown by default in the picker. */
  featured?: boolean;
}
/** Whether an engine can serve a turn right now, beside the installed
 *  availability the registry reports. Advisory: an engine with no reading is
 *  healthy, and a stale reading only reorders a chain, never refuses a turn. */
export interface EngineHealth {
  state: "ok" | "exhausted" | "degraded";
  /** ISO. The reopening the engine itself stated, verbatim. */
  until?: string;
  /** The binding quota window as telemetry names it (`5h`, `7d`), when it does. */
  window?: string;
  reason?: string;
  observedAt?: string;
}
export interface EngineRegistryEntry {
  name: string;
  /** Operator-facing name, when the gateway's engine adapter supplies one. */
  label?: string;
  available: boolean;
  defaultModel: string;
  effortMechanism: "claude-flag" | "codex-config" | "grok-flag" | "pi-flag" | "none";
  models: ModelInfo[];
  supportsPty?: boolean; // interactive PTY/CLI view (`/ws/pty`)
  health?: EngineHealth;
}
export interface EnginesResponse {
  default: string;
  engines: Record<string, EngineRegistryEntry>;
}

/**
 * Whether an engine can serve the interactive PTY view.
 *
 * `undefined` means the registry has not arrived (or failed): the answer is
 * unknown, not `false`. Collapsing unknown to `false` silently forces the chat
 * view and drops the interactive mode from sends while the request is in
 * flight (issue #122). Consumers should keep the user's choice until they know.
 */
export function engineSupportsPty(
  registry: EnginesResponse | undefined,
  engine: string | undefined,
): boolean | undefined {
  if (!engine) return true
  if (!registry) return undefined
  return registry.engines?.[engine]?.supportsPty === true
}

export interface EngineSelectOption {
  value: string
  label: string
  disabled: boolean
}

const engineLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)

/**
 * Options for the default-engine select.
 *
 * Called before `/api/engines` resolves, and when a config names an engine this
 * gateway does not report, the configured value still has to render: an empty
 * `<option>` list leaves the operator staring at a blank control with no way to
 * tell a bad config from a loading registry (#122).
 */
export function engineSelectOptions(
  registry: EnginesResponse | undefined,
  current: string,
  state: { error?: boolean } = {},
): EngineSelectOption[] {
  const entries = Object.values(registry?.engines ?? {})
  if (entries.length === 0) {
    const reason = state.error ? 'engine registry unavailable' : 'loading engines…'
    return [{ value: current, label: `${engineLabel(current)} — ${reason}`, disabled: false }]
  }
  const options = entries.map((entry) => ({
    value: entry.name,
    label: entry.label ?? engineLabel(entry.name),
    disabled: !entry.available,
  }))
  if (!options.some((option) => option.value === current)) {
    options.unshift({
      value: current,
      label: `${engineLabel(current)} — not reported by this gateway`,
      disabled: false,
    })
  }
  return options
}
