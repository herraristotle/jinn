import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Engine,
  EngineResult,
  InterruptibleEngine,
  JinnConfig,
} from "../../../shared/types.js";
import type { TurnReceipt, TurnSurface } from "../types.js";

// Isolate the DB: JINN_HOME must be set before the registry loads
// (SESSIONS_DB is resolved from JINN_HOME at module load). A static import
// would run before the assignment above, so these two load here instead.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-turn-watchdog-"));
process.env.JINN_HOME = tmp;
const reg = await import("../../registry.js");
const { runTurn } = await import("../runner.js");

const ENGINE = "claude";
/** Deadline the test config sets; the kill grace is the runner's own constant. */
const TIMEOUT_MS = 1_000;

afterEach(() => {
  vi.useRealTimers();
});

function config(): JinnConfig {
  return {
    gateway: {},
    engines: { default: ENGINE },
    sessions: { turnTimeoutMs: TIMEOUT_MS },
  } as unknown as JinnConfig;
}

function recordingSurface() {
  const replies: string[] = [];
  const receipts: TurnReceipt[] = [];
  const surface: TurnSurface = {
    started: async () => {},
    delta: () => {},
    notice: async () => {},
    reply: async (text) => { replies.push(text); },
    waiting: async () => {},
    settled: async (receipt) => { receipts.push(receipt); },
  };
  return { surface, replies, receipts };
}

/** An interruptible engine whose run() never settles — the queue-pinning wedge. */
function wedgedEngine(): { engine: InterruptibleEngine; killed: string[]; runStarted: () => boolean } {
  const killed: string[] = [];
  let started = false;
  const engine: InterruptibleEngine = {
    name: ENGINE,
    run: () => {
      started = true;
      return new Promise<EngineResult>(() => {});
    },
    kill: (_sessionId, reason) => { killed.push(reason ?? ""); },
    isAlive: () => true,
    killAll: () => {},
    killIdle: () => {},
  };
  return { engine, killed, runStarted: () => started };
}

/** An engine with no interruptible surface at all: the watchdog cannot kill it. */
function unkillableWedge(): Engine {
  return {
    name: ENGINE,
    run: () => new Promise<EngineResult>(() => {}),
  };
}

function answeringEngine(text: string): { engine: Engine; killed: string[] } {
  const killed: string[] = [];
  const engine: InterruptibleEngine = {
    name: ENGINE,
    run: async () => ({ sessionId: "engine-thread-1", result: text }),
    kill: (_sessionId, reason) => { killed.push(reason ?? ""); },
    isAlive: () => false,
    killAll: () => {},
    killIdle: () => {},
  };
  return { engine, killed };
}

/**
 * Let runTurn progress to engine.run() without advancing the fake clock: the
 * watchdog must already be armed before the test moves time, or it would never
 * fire. setImmediate is deliberately left real.
 */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (check()) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`never observed: ${what}`);
}

async function startTurn(
  engine: Engine,
  sourceRef: string,
  surface: TurnSurface,
): Promise<{ sessionId: string; done: Promise<void> }> {
  const sessionId = reg.createSession({ engine: ENGINE, source: "web", sourceRef, model: "opus" }).id;
  const attempt = reg.beginSessionAttempt(sessionId)!;
  const done = runTurn({
    session: reg.getSession(sessionId)!,
    attemptToken: attempt.attemptToken!,
    prompt: "do the work",
    attachments: [],
    config: config(),
    engines: new Map([[ENGINE, engine]]),
    gatewayBootId: "test-boot",
    connectorNames: [],
    channel: "web",
    user: "operator",
  }, surface);
  return { sessionId, done };
}

describe("the turn wall-clock watchdog", () => {
  it("kills a wedged engine at the deadline, then force-settles it as a timeout error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { surface, replies, receipts } = recordingSurface();
    const { engine, killed, runStarted } = wedgedEngine();

    const { sessionId, done } = await startTurn(engine, "web:wedged", surface);
    await until(runStarted, "engine.run");

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(killed).toHaveLength(1);
    expect(killed[0]).toContain(`${TIMEOUT_MS}ms`);
    // Kill alone settles nothing here: the grace period is what frees the slot.
    expect(reg.getSession(sessionId)!.status).toBe("running");

    await vi.advanceTimersByTimeAsync(5_000);
    await done;

    const live = reg.getSession(sessionId)!;
    expect(live.status).toBe("error");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.error).toContain(`Turn timed out after ${TIMEOUT_MS}ms`);
    expect(replies[0]).toContain(`Turn timed out after ${TIMEOUT_MS}ms`);
  });

  it("force-settles a turn whose engine has no kill() once the grace expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { surface, receipts } = recordingSurface();

    const { sessionId, done } = await startTurn(unkillableWedge(), "web:unkillable", surface);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 5_000);
    await done;

    expect(reg.getSession(sessionId)!.status).toBe("error");
    expect(receipts[0]!.error).toContain(`Turn timed out after ${TIMEOUT_MS}ms`);
  });

  it("leaves a fast turn alone: it settles normally and the watchdog never fires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { surface, replies, receipts } = recordingSurface();
    const { engine, killed } = answeringEngine("all done");

    const { sessionId, done } = await startTurn(engine, "web:fast", surface);
    await until(() => receipts.length > 0, "the turn to settle");
    await done;

    // Past deadline + grace with nothing armed: no late kill, no second settle.
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 5_000);

    expect(killed).toHaveLength(0);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.error).toBeNull();
    expect(receipts[0]!.result).toBe("all done");
    expect(replies).toContain("all done");
    expect(reg.getSession(sessionId)!.status).toBe("idle");
  });
});
