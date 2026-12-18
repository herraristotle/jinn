import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { EngineResult, EngineSkillMount, StreamDelta } from "../../shared/types.js";
import { SKILLS_DIR } from "../../shared/paths.js";
import { makeFakeProc, flush, type SpawnCall } from "./support/pi-spawn-harness.js";

const spawnCalls: SpawnCall[] = [];

vi.mock("node:child_process", () => ({
  spawn: vi.fn((bin: string, args: string[], opts: unknown) => {
    const proc = makeFakeProc();
    spawnCalls.push({ bin, args, opts, proc });
    return proc;
  }),
}));

import { OmpEngine } from "../omp.js";

async function startRun(overrides: {
  resumeSessionId?: string;
  onStream?: (d: StreamDelta) => void;
  skillMount?: EngineSkillMount;
} = {}) {
  const engine = new OmpEngine();
  const promise = engine.run({
    prompt: "hello",
    cwd: "/tmp",
    sessionId: "jinn-omp-1",
    model: "local/big-pickle",
    ...overrides,
  });
  await flush();
  return { engine, promise, call: spawnCalls[spawnCalls.length - 1]! };
}

beforeEach(() => {
  spawnCalls.length = 0;
});

describe("OmpEngine", () => {
  it("invokes omp in JSON print mode with the full provider/model selector and a UUID session id", async () => {
    const { call } = await startRun();
    expect(call.args).toContain("-p");
    expect(call.args).toContain("--mode");
    expect(call.args).toContain("json");
    expect(call.args).toEqual(expect.arrayContaining(["--model", "local/big-pickle"]));
    const idIndex = call.args.indexOf("--session-id");
    expect(call.args[idIndex + 1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(call.args).toContain("--session-dir");
  });

  it("mounts only the employee's selected skills and disables discovery", async () => {
    const { call, promise } = await startRun({ skillMount: { installed: ["alpha", "beta"], selected: ["alpha"] } });
    expect(call.args).toEqual(expect.arrayContaining(["--no-skills", "--skill", path.join(SKILLS_DIR, "alpha")]));
    expect(call.args).not.toContain(path.join(SKILLS_DIR, "beta"));
    call.proc.close(0);
    await promise;
  });

  it("resumes the OMP session id returned by the previous turn", async () => {
    const { call } = await startRun({ resumeSessionId: "11111111-2222-4333-8444-555555555555" });
    expect(call.args).toEqual(expect.arrayContaining(["--session-id", "11111111-2222-4333-8444-555555555555"]));
  });

  it("streams OMP text deltas and resolves the final agent_end answer", async () => {
    const deltas: StreamDelta[] = [];
    const { promise, call } = await startRun({ onStream: (d) => deltas.push(d) });
    call.proc.emitStdout(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hi" } }) + "\n");
    call.proc.emitStdout(JSON.stringify({
      type: "agent_end",
      messages: [{ role: "assistant", content: [{ type: "text", text: "Hi" }] }],
    }) + "\n");
    await flush();
    call.proc.close(0);
    const result = await promise;
    expect(result).toMatchObject({ result: "Hi" });
    expect(deltas).toContainEqual({ type: "text", content: "Hi" });
  });

  it("reports cost and input-context usage from the assistant message", async () => {
    const { promise, call } = await startRun();
    call.proc.emitStdout(JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: { input: 100, output: 5, cacheRead: 20, cacheWrite: 3, cost: { total: 0.25 } },
      },
    }) + "\n");
    call.proc.emitStdout(JSON.stringify({
      type: "agent_end",
      messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
    }) + "\n");
    await flush();
    call.proc.close(0);
    const result: EngineResult = await promise;
    expect(result.cost).toBe(0.25);
    expect(result.contextTokens).toBe(123);
  });
});
