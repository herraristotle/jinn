import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../../shared/types.js";
import {
  createRegisteredEngines,
  killRegisteredEngines,
  listEngineAdapters,
  registerEngineAdapter,
  unregisterEngineAdapter,
  validateEngineAdapter,
  type EngineAdapter,
  type EngineFactoryContext,
} from "../registry.js";
import type { PtyViewEngine } from "../pty-view-engine.js";

const ctx = {} as EngineFactoryContext;

function fakeEngine(name: string, methods: Record<string, unknown> = {}): Engine {
  return {
    name,
    run: async () => ({ sessionId: "", result: "" }),
    ...methods,
  } as unknown as Engine;
}

function adapter(name: string, overrides: Partial<EngineAdapter> = {}): EngineAdapter {
  return {
    name,
    label: name.toUpperCase(),
    configFields: [{ key: "bin", type: "string", label: "Binary" }],
    capabilities: { ptyView: false },
    create: () => ({ work: fakeEngine(name) }),
    ...overrides,
  };
}

// The adapter map is process-wide, so every test that registers must leave the
// map as it found it.
afterEach(() => {
  for (const registered of listEngineAdapters()) {
    if (registered.name.startsWith("test-")) unregisterEngineAdapter(registered.name);
  }
});

describe("validateEngineAdapter", () => {
  it("rejects every malformed shape before it can register", () => {
    const candidates: unknown[] = [
      null,
      adapter("test-a", { name: "" }),
      adapter("test-a", { name: "Test A" }),
      adapter("test-a", { label: " " }),
      adapter("test-a", { create: undefined as never }),
      adapter("test-a", { capabilities: {} as never }),
      adapter("test-a", { configFields: undefined as never }),
      adapter("test-a", { configFields: [{ key: "bin", type: "select", label: "x" }] as never }),
      adapter("test-a", { configFields: [{ key: " ", type: "string", label: "x" }] }),
      adapter("test-a", { configFields: [{ key: "bin", type: "string", label: "" }] }),
    ];

    for (const candidate of candidates) {
      expect(() => validateEngineAdapter(candidate)).toThrow();
    }
  });

  it("refuses a second adapter for the same engine name", () => {
    registerEngineAdapter(adapter("test-dup"));

    expect(() => registerEngineAdapter(adapter("test-dup"))).toThrow(/already registered/);
  });
});

describe("createRegisteredEngines", () => {
  it("builds every registered adapter in registration order", () => {
    registerEngineAdapter(adapter("test-batch"));
    registerEngineAdapter(adapter("test-other"));

    const built = createRegisteredEngines(ctx);

    expect([...built.workEngines.keys()]).toEqual(["test-batch", "test-other"]);
  });

  it("keeps a work engine that doubles as its PTY engine in the kill list once", () => {
    const shared = fakeEngine("test-shared");
    registerEngineAdapter(adapter("test-shared", {
      capabilities: { ptyView: true },
      create: () => ({ work: shared, pty: shared as unknown as Engine & PtyViewEngine }),
    }));

    const built = createRegisteredEngines(ctx);

    expect(built.ptyViewEngines).toEqual({ "test-shared": shared });
    expect(built.created).toEqual([shared]);
  });

  it("fails a boot whose declared PTY view produced no view engine", () => {
    registerEngineAdapter(adapter("test-declared", { capabilities: { ptyView: true } }));

    expect(() => createRegisteredEngines(ctx)).toThrow(/declares ptyView but produced no PTY engine/);
  });

  it("fails a boot with a view engine no route was declared for", () => {
    const pty = fakeEngine("test-undeclared") as unknown as Engine & PtyViewEngine;
    registerEngineAdapter(adapter("test-undeclared", { create: () => ({ work: fakeEngine("test-undeclared"), pty }) }));

    expect(() => createRegisteredEngines(ctx)).toThrow(/without declaring ptyView/);
  });
});

describe("killRegisteredEngines", () => {
  it("kills every interruptible instance and skips engines without the surface", () => {
    const killAll = vi.fn();
    const interruptible = fakeEngine("test-pty", {
      kill: () => {},
      isAlive: () => false,
      killAll,
      killIdle: () => {},
    });
    const batch = fakeEngine("test-batch");

    killRegisteredEngines([interruptible, batch]);

    expect(killAll).toHaveBeenCalledTimes(1);
  });
});
