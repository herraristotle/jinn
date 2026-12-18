/**
 * Engine adapter registry — one registration per coding-agent CLI.
 *
 * The gateway used to construct every engine inline in `gateway/server.ts`, name
 * each one again in the shutdown kill list, and hand-build the `/ws/pty` record.
 * Adding an engine meant editing server.ts in three places, and the kill list
 * silently fell behind: omp and opencode were absent from it, so their live
 * processes outlived a gateway shutdown. Construction, PTY-view membership and
 * teardown now read one registration, so a new engine is a registration, not a
 * gateway edit.
 *
 * Registration fails closed: a malformed adapter throws where it registers,
 * instead of surfacing as a half-wired engine in the middle of a turn.
 */

import { isInterruptibleEngine } from "../shared/types.js";
import type { Engine, JinnConfig } from "../shared/types.js";
import type { HookRegistry } from "../gateway/hook-registry.js";
import type { PtyLifecycleManager, PtyLifecycleOpts } from "./pty-lifecycle.js";
import type { PtyViewEngine } from "./pty-view-engine.js";

/** One editable key of an engine's `engines.<name>` config block, declared so
 * the settings UI can render the form without a bespoke component per engine. */
export interface EngineConfigField {
  /** Key inside the block, e.g. `bin` or `model`. */
  key: string;
  /** `model` is a picker fed by the resolved model registry and `effort` by the
   *  engine's discovered effort levels; the rest are plain inputs. */
  type: "string" | "number" | "boolean" | "model" | "effort";
  /** Operator-facing label. */
  label: string;
  placeholder?: string;
}

export interface EngineCapabilities {
  /** Serves the dashboard's live xterm view (`/ws/pty`). */
  ptyView: boolean;
}

/** What one adapter's factory hands back for a single boot. */
export interface EngineInstances {
  /** Owns work turns for this engine name — the session routing map's value. */
  work: Engine;
  /** Live PTY behind `/ws/pty`. Required when `capabilities.ptyView` is set. */
  pty?: Engine & PtyViewEngine;
}

/** The gateway-side services an adapter's factory may reach for. */
export interface EngineFactoryContext {
  /** Boot config; an adapter reads its own `engines.<name>` block from it. */
  config: JinnConfig;
  /** Hook relay shared with the internal hook route. */
  hookRegistry: HookRegistry;
  /** A PTY lifecycle with the gateway's global idle cap already wired in. */
  createPtyLifecycle(opts: Omit<PtyLifecycleOpts, "maxLivePtys" | "onIdleStateChange">): PtyLifecycleManager;
  /** Re-publish live PTY pids to gateway.json after a lifecycle adopts or releases one. */
  onPtyActivity(): void;
}

export interface EngineAdapter {
  /** Lowercase; also the `engines.<name>` config key. */
  name: string;
  /** As the operator reads it — settings UI, model selector, boot log. */
  label: string;
  /** Declarative `engines.<name>` form the settings UI renders. */
  configFields: readonly EngineConfigField[];
  capabilities: EngineCapabilities;
  /** Construct this engine's instances. Called once per gateway boot. */
  create(ctx: EngineFactoryContext): EngineInstances;
}

const adapters = new Map<string, EngineAdapter>();

/** Config keys are lowercase and dash-separated, like the engine names themselves. */
const ADAPTER_NAME = /^[a-z][a-z0-9-]*$/;
const FIELD_TYPES: Record<string, true> = {
  string: true,
  number: true,
  boolean: true,
  model: true,
  effort: true,
};

/** Name, label, and factory — the fields every later error message quotes, so
 *  they are checked first and in this order. Returns the validated name so
 *  the remaining checks can quote it without re-proving it is a string. */
function validateAdapterIdentity(adapter: Partial<EngineAdapter>): string {
  if (typeof adapter.name !== "string" || !ADAPTER_NAME.test(adapter.name)) {
    throw new Error(`engine adapter name must match ${ADAPTER_NAME.source}: ${JSON.stringify(adapter.name)}`);
  }
  if (typeof adapter.label !== "string" || adapter.label.trim() === "") {
    throw new Error(`engine adapter "${adapter.name}" needs a non-empty label`);
  }
  if (typeof adapter.create !== "function") {
    throw new Error(`engine adapter "${adapter.name}" needs a create() factory`);
  }
  return adapter.name;
}

/** One configField's checks; the message still quotes the owning adapter. */
function validateConfigField(field: unknown, adapterName: string): void {
  if (typeof field !== "object" || field === null) {
    throw new Error(`engine adapter "${adapterName}" has a configField that is not an object`);
  }
  const candidate = field as Partial<EngineAdapter["configFields"][number]>;
  if (typeof candidate.key !== "string" || candidate.key.trim() === "") {
    throw new Error(`engine adapter "${adapterName}" has a configField with an empty key`);
  }
  if (typeof candidate.type !== "string" || !FIELD_TYPES[candidate.type]) {
    throw new Error(`engine adapter "${adapterName}" field "${candidate.key}" has unknown type ${JSON.stringify(candidate.type)}`);
  }
  if (typeof candidate.label !== "string" || candidate.label.trim() === "") {
    throw new Error(`engine adapter "${adapterName}" field "${candidate.key}" needs a non-empty label`);
  }
}

/** Fail closed on a malformed adapter: every field is checked before one is
 *  admitted, because a bad adapter fails at boot for every engine, not just
 *  its own. */
export function validateEngineAdapter(candidate: unknown): asserts candidate is EngineAdapter {
  if (typeof candidate !== "object" || candidate === null) {
    throw new Error("engine adapter must be an object");
  }
  const adapter = candidate as Partial<EngineAdapter>;
  const name = validateAdapterIdentity(adapter);
  if (typeof adapter.capabilities !== "object" || adapter.capabilities === null
    || typeof adapter.capabilities.ptyView !== "boolean") {
    throw new Error(`engine adapter "${name}" needs a boolean capabilities.ptyView`);
  }
  if (!Array.isArray(adapter.configFields)) {
    throw new Error(`engine adapter "${name}" needs a configFields array`);
  }
  for (const field of adapter.configFields) {
    validateConfigField(field, name);
  }
}

export function registerEngineAdapter(adapter: EngineAdapter): void {
  validateEngineAdapter(adapter);
  if (adapters.has(adapter.name)) {
    throw new Error(`engine adapter "${adapter.name}" is already registered`);
  }
  adapters.set(adapter.name, adapter);
}

export function unregisterEngineAdapter(name: string): boolean {
  return adapters.delete(name);
}

export function getEngineAdapter(name: string): EngineAdapter | undefined {
  return adapters.get(name);
}

export function requireEngineAdapter(name: string): EngineAdapter {
  const adapter = adapters.get(name);
  if (!adapter) {
    throw new Error(`no engine adapter registered for "${name}" (registered: ${[...adapters.keys()].join(", ") || "none"})`);
  }
  return adapter;
}

/** Registration order — the boot log and the construction loop follow it. */
export function listEngineAdapters(): EngineAdapter[] {
  return [...adapters.values()];
}

export interface RegisteredEngines {
  /** Engine that owns work turns, by engine name. */
  workEngines: Map<string, Engine>;
  /** PTY engine behind `/ws/pty`, by engine name. */
  ptyViewEngines: Record<string, Engine & PtyViewEngine>;
  /** Both instances per adapter, for callers that need a concrete class. */
  instances: ReadonlyMap<string, EngineInstances>;
  /** Every constructed instance, deduplicated — the shutdown kill list. */
  created: Engine[];
}

/** Construct every registered adapter once. The PTY-view contract is enforced
 *  here rather than at registration: it is only observable from a built
 *  instance, and a gateway that boots with a view engine no `/ws/pty` route can
 *  reach has already failed. */
export function createRegisteredEngines(ctx: EngineFactoryContext): RegisteredEngines {
  const workEngines = new Map<string, Engine>();
  const ptyViewEngines: Record<string, Engine & PtyViewEngine> = {};
  const instances = new Map<string, EngineInstances>();
  const created: Engine[] = [];
  // claude's work engine IS its PTY engine; one instance, one kill.
  const claim = (instance: Engine): void => {
    if (!created.includes(instance)) created.push(instance);
  };

  for (const adapter of listEngineAdapters()) {
    const built = adapter.create(ctx);
    if (!built?.work) {
      throw new Error(`engine adapter "${adapter.name}" produced no work engine`);
    }
    if (adapter.capabilities.ptyView && !built.pty) {
      throw new Error(`engine adapter "${adapter.name}" declares ptyView but produced no PTY engine`);
    }
    if (!adapter.capabilities.ptyView && built.pty) {
      throw new Error(`engine adapter "${adapter.name}" produced a PTY engine without declaring ptyView`);
    }
    workEngines.set(adapter.name, built.work);
    instances.set(adapter.name, built);
    claim(built.work);
    if (built.pty) {
      ptyViewEngines[adapter.name] = built.pty;
      claim(built.pty);
    }
  }
  return { workEngines, ptyViewEngines, instances, created };
}

/**
 * Terminate every instance a boot constructed. It takes the list
 * `createRegisteredEngines` returned rather than engine names: a batch engine
 * (omp, opencode) owns no PTY and no lifecycle, so a hand-maintained kill list
 * is exactly how it came to be missed and left running past shutdown.
 */
export function killRegisteredEngines(created: Iterable<Engine>): void {
  for (const engine of created) {
    if (isInterruptibleEngine(engine)) engine.killAll();
  }
}
