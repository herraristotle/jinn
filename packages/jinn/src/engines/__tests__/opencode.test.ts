import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import type { EngineSkillMount, StreamDelta } from "../../shared/types.js";
import { makeFakeProc, flush, type SpawnCall } from "./support/pi-spawn-harness.js";

const spawnCalls: SpawnCall[] = [];

vi.mock("node:child_process", () => ({
  spawn: vi.fn((bin: string, args: string[], opts: unknown) => {
    const proc = makeFakeProc();
    spawnCalls.push({ bin, args, opts, proc });
    return proc;
  }),
}));

import { OpenCodeEngine } from "../opencode.js";

async function startRun(overrides: {
  resumeSessionId?: string;
  onStream?: (d: StreamDelta) => void;
  skillMount?: EngineSkillMount;
} = {}) {
  const engine = new OpenCodeEngine();
  const promise = engine.run({
    prompt: "hello",
    cwd: "/tmp",
    sessionId: "jinn-open-1",
    model: "opencode/big-pickle",
    ...overrides,
  });
  await flush();
  return { engine, promise, call: spawnCalls[spawnCalls.length - 1]! };
}

beforeEach(() => {
  spawnCalls.length = 0;
});

describe("OpenCodeEngine", () => {
  it("runs opencode with JSON output, auto-approved permissions, and the registry model", async () => {
    const { call } = await startRun();
    expect(call.args.slice(0, 4)).toEqual(["run", "--format", "json", "--auto"]);
    expect(call.args).toEqual(expect.arrayContaining(["--model", "opencode/big-pickle"]));
    expect(call.opts).toMatchObject({
      env: expect.objectContaining({ OPENCODE_DISABLE_PROJECT_CONFIG: "true" }),
    });
  });

  it("denies unselected skills in the per-session config", async () => {
    const { call, promise } = await startRun({
      skillMount: { installed: ["alpha", "beta", "gamma"], selected: ["beta"] },
    });
    const env = call.opts as { env?: Record<string, string> };
    const configPath = env.env?.OPENCODE_CONFIG;
    expect(configPath).toBeTruthy();
    const config = JSON.parse(fs.readFileSync(configPath!, "utf-8"));
    expect(config.permissions).toEqual([
      { action: "skill", resource: "alpha", effect: "deny" },
      { action: "skill", resource: "gamma", effect: "deny" },
    ]);
    call.proc.close(0);
    await promise;
  });

  it("resumes an OpenCode session by id", async () => {
    const { call } = await startRun({ resumeSessionId: "ses_resume" });
    expect(call.args).toEqual(expect.arrayContaining(["--session", "ses_resume"]));
  });

  it("streams text and tool activity, then resolves the final answer and session id", async () => {
    const deltas: StreamDelta[] = [];
    const { promise, call } = await startRun({ onStream: (d) => deltas.push(d) });
    call.proc.emitStdout(JSON.stringify({
      type: "tool_use",
      sessionID: "ses_new",
      part: {
        id: "call_1",
        tool: "read",
        state: { status: "completed", input: { path: "/tmp/a" }, output: "contents" },
      },
    }) + "\n");
    call.proc.emitStdout(JSON.stringify({
      type: "step_finish",
      part: { cost: 0.5, tokens: { input: 100, output: 5, cache: { read: 20, write: 0 } } },
    }) + "\n");
    call.proc.emitStdout(JSON.stringify({ type: "text", part: { text: "final" } }) + "\n");
    await flush();
    call.proc.close(0);
    const result = await promise;

    expect(result).toMatchObject({ result: "final", sessionId: "ses_new", cost: 0.5, contextTokens: 120 });
    expect(deltas).toContainEqual(expect.objectContaining({ type: "tool_use", toolName: "read" }));
    expect(deltas).toContainEqual(expect.objectContaining({ type: "tool_result", content: "contents" }));
    expect(deltas).toContainEqual({ type: "text", content: "final" });
  });

  it("treats an error event as the turn failure", async () => {
    const { promise, call } = await startRun();
    call.proc.emitStdout(JSON.stringify({ type: "error", error: { message: "provider rejected the request" } }) + "\n");
    await flush();
    call.proc.close(1);
    const result = await promise;
    expect(result.error).toMatch(/provider rejected the request/);
  });
});
