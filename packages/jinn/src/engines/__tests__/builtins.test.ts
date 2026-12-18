import { describe, expect, it, vi } from "vitest";

// claude-interactive.ts loads node-pty natively at import time, which fails on
// CI runners. Nothing here spawns a PTY; the module only needs to load.
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

import { HookRegistry } from "../../gateway/hook-registry.js";
import { ENGINE_NAMES, PTY_VIEW_ENGINE_NAMES } from "../../shared/models.js";
import { BUILTIN_ENGINE_ADAPTERS, requireInteractiveClaudeEngine } from "../builtins.js";
import { InteractiveClaudeEngine } from "../claude-interactive.js";
import type { PtyLifecycleManager } from "../pty-lifecycle.js";
import { getEngineAdapter } from "../registry.js";

describe("built-in engine adapters", () => {
  it("registers exactly the engines the model registry names, in its order", () => {
    expect(BUILTIN_ENGINE_ADAPTERS.map((adapter) => adapter.name)).toEqual([...ENGINE_NAMES]);

    for (const name of ENGINE_NAMES) {
      expect(getEngineAdapter(name)?.name).toBe(name);
    }
  });

  it("declares the /ws/pty view for exactly the PTY-capable engines", () => {
    const withView = BUILTIN_ENGINE_ADAPTERS
      .filter((adapter) => adapter.capabilities.ptyView)
      .map((adapter) => adapter.name);

    expect(withView).toEqual([...PTY_VIEW_ENGINE_NAMES]);
  });

  it("gives every engine a distinct operator-facing label", () => {
    const labels = BUILTIN_ENGINE_ADAPTERS.map((adapter) => adapter.label);

    expect(labels.every((label) => label.trim().length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("narrows the claude instance to the interactive engine the fork path needs", () => {
    const lifecycle = {
      onRelease: vi.fn(),
      getWarm: () => undefined,
    } as unknown as PtyLifecycleManager;
    const hookRegistry = new HookRegistry();

    try {
      const engine = new InteractiveClaudeEngine(lifecycle, hookRegistry, {});
      expect(requireInteractiveClaudeEngine(new Map([["claude", { work: engine }]]))).toBe(engine);
      expect(() => requireInteractiveClaudeEngine(new Map())).toThrow(/"claude" adapter/);
      expect(() => requireInteractiveClaudeEngine(new Map([["claude", { work: {} as never }]])))
        .toThrow(/InteractiveClaudeEngine/);
    } finally {
      hookRegistry.dispose();
    }
  });
});
