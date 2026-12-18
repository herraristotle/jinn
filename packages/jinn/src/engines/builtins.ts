/**
 * The built-in engine adapters. Importing this module registers them, so the
 * gateway's construction loop, `/ws/pty` routing and shutdown teardown all read
 * one set with no call for a caller to forget. Adding an engine here is the
 * whole change: `gateway/server.ts` builds whatever the registry holds.
 */

import { InteractiveClaudeEngine } from "./claude-interactive.js";
import { CodexEngine } from "./codex.js";
import { CodexInteractiveEngine } from "./codex-interactive.js";
import { createAntigravityEnginePair } from "./antigravity-runtime.js";
import { GrokEngine } from "./grok.js";
import { GrokInteractiveEngine } from "./grok-interactive.js";
import { HermesAcpEngine } from "./hermes-acp.js";
import { HermesInteractiveEngine } from "./hermes-interactive.js";
import { PiEngine } from "./pi.js";
import { OmpEngine } from "./omp.js";
import { OpenCodeEngine } from "./opencode.js";
import { normalizeClaudeEngineConfig } from "../shared/config.js";
import { cleanupSessionSettings } from "../shared/claude-settings.js";
import { CLAUDE_SETTINGS_DIR } from "../shared/paths.js";
import { cleanupMcpConfigFile } from "../mcp/resolver.js";
import { registerEngineAdapter, type EngineAdapter, type EngineConfigField, type EngineInstances } from "./registry.js";

const binField = (key: string, label: string, placeholder: string): EngineConfigField =>
  ({ key, type: "string", label, placeholder });

const modelField: EngineConfigField = { key: "model", type: "model", label: "Model" };
const effortField: EngineConfigField = { key: "effortLevel", type: "effort", label: "Effort level" };

/**
 * Claude work turns (chat, employees, cron, child sessions) ride the
 * interactive PTY engine → cc_entrypoint=cli, covered by the Max subscription
 * (per-content-block streaming via transcript tail). The same instance backs
 * the dashboard's xterm view, so `work` and `pty` are one object here.
 */
const claudeAdapter: EngineAdapter = {
  name: "claude",
  label: "Claude",
  configFields: [
    binField("bin", "Binary", "claude"),
    modelField,
    effortField,
    { key: "maxLivePtys", type: "number", label: "Max live PTYs" },
    { key: "autoApproveSafetyPrompts", type: "boolean", label: "Auto-approve safety prompts" },
  ],
  capabilities: { ptyView: true },
  create(ctx) {
    const lifecycle = ctx.createPtyLifecycle({
      onAdopt: () => ctx.onPtyActivity(),
      onCleanup: (id) => {
        cleanupSessionSettings(CLAUDE_SETTINGS_DIR, id);
        // The --mcp-config temp file stays on the PTY's command line for its whole
        // life (a cold respawn re-reads it), so it dies with the PTY, not the turn.
        cleanupMcpConfigFile(id);
        ctx.hookRegistry.unregister(id);
        ctx.onPtyActivity();
      },
    });
    const claude = normalizeClaudeEngineConfig(ctx.config.engines.claude);
    const engine = new InteractiveClaudeEngine(lifecycle, ctx.hookRegistry, {
      autoApproveSafetyPrompts: claude.autoApproveSafetyPrompts,
    });
    return { work: engine, pty: engine };
  },
};

/** Two modes: headless `codex exec --json` owns queued work turns, a real
 *  `codex` TUI PTY backs the dashboard CLI view. */
const codexAdapter: EngineAdapter = {
  name: "codex",
  label: "Codex",
  configFields: [binField("bin", "Binary", "codex"), modelField, effortField],
  capabilities: { ptyView: true },
  create(ctx) {
    const lifecycle = ctx.createPtyLifecycle({
      onAdopt: () => ctx.onPtyActivity(),
      onCleanup: () => ctx.onPtyActivity(),
    });
    return { work: new CodexEngine(), pty: new CodexInteractiveEngine(lifecycle) };
  },
};

/** Mirrors Codex/Grok: stream-JSON print mode owns queued work turns, a
 *  separate PTY instance backs the dashboard terminal. */
const antigravityAdapter: EngineAdapter = {
  name: "antigravity",
  label: "Antigravity",
  configFields: [binField("bin", "Binary", "agy"), modelField, effortField],
  capabilities: { ptyView: true },
  create(ctx) {
    const lifecycle = ctx.createPtyLifecycle({
      onAdopt: () => ctx.onPtyActivity(),
      onCleanup: () => ctx.onPtyActivity(),
    });
    const { work, pty } = createAntigravityEnginePair(lifecycle);
    return { work, pty };
  },
};

const grokAdapter: EngineAdapter = {
  name: "grok",
  label: "Grok",
  configFields: [binField("bin", "Binary", "grok"), modelField, effortField],
  capabilities: { ptyView: true },
  create(ctx) {
    const lifecycle = ctx.createPtyLifecycle({
      onAdopt: () => ctx.onPtyActivity(),
      onCleanup: () => ctx.onPtyActivity(),
    });
    return { work: new GrokEngine(), pty: new GrokInteractiveEngine(lifecycle) };
  },
};

const piAdapter: EngineAdapter = {
  name: "pi",
  label: "Pi",
  configFields: [binField("bin", "Binary", "pi"), modelField, effortField],
  capabilities: { ptyView: false },
  create: () => ({ work: new PiEngine() }),
};

const hermesAdapter: EngineAdapter = {
  name: "hermes",
  label: "Hermes",
  configFields: [binField("bin", "Binary", "hermes"), modelField],
  capabilities: { ptyView: true },
  create(ctx) {
    const lifecycle = ctx.createPtyLifecycle({
      onAdopt: () => ctx.onPtyActivity(),
      onCleanup: () => ctx.onPtyActivity(),
    });
    return { work: new HermesAcpEngine(), pty: new HermesInteractiveEngine(lifecycle) };
  },
};

const opencodeAdapter: EngineAdapter = {
  name: "opencode",
  label: "OpenCode",
  configFields: [binField("bin", "Binary", "opencode"), modelField],
  capabilities: { ptyView: false },
  create: () => ({ work: new OpenCodeEngine() }),
};

const ompAdapter: EngineAdapter = {
  name: "omp",
  label: "OMP",
  configFields: [binField("bin", "Binary", "omp"), modelField, effortField],
  capabilities: { ptyView: false },
  create: () => ({ work: new OmpEngine() }),
};

/** ENGINE_NAMES order, so the boot log and construction loop read top-down. */
export const BUILTIN_ENGINE_ADAPTERS: readonly EngineAdapter[] = [
  claudeAdapter,
  codexAdapter,
  antigravityAdapter,
  grokAdapter,
  piAdapter,
  hermesAdapter,
  opencodeAdapter,
  ompAdapter,
];

for (const adapter of BUILTIN_ENGINE_ADAPTERS) registerEngineAdapter(adapter);

/**
 * The Claude adapter's work engine doubles as the interactive PTY engine the
 * fork path needs (`cc_entrypoint=cli`). Narrowed with a runtime check rather
 * than a cast: "this is the interactive engine" is a claim about which adapter
 * produced it, and a cast would stop being true the day the adapter changes.
 */
export function requireInteractiveClaudeEngine(
  instances: ReadonlyMap<string, EngineInstances>,
): InteractiveClaudeEngine {
  const work = instances.get("claude")?.work;
  if (!(work instanceof InteractiveClaudeEngine)) {
    throw new Error('the "claude" adapter did not construct an InteractiveClaudeEngine');
  }
  return work;
}
