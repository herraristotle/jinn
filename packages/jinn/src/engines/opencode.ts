import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { EngineResult, EngineRunOpts, InterruptibleEngine } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { resolveBin } from "../shared/resolve-bin.js";
import { killProcessTree, spawnableCommand } from "../shared/windows-spawn.js";
import { buildEngineChildEnv } from "../shared/child-env.js";
import { cleanupOpenCodeConfig, writeOpenCodeConfig, type OpenCodeConfigHandle } from "./opencode-mcp.js";
import { deliverPrompt, handleStderr, handleStreamLine, type LiveProcess } from "./opencode-stream.js";

/** What `run` prepares before spawning: resolved command, prompt, session context. */
interface PreparedTurn {
  bin: string;
  args: string[];
  prompt: string;
  env: Record<string, string>;
  trackingId: string;
  config: OpenCodeConfigHandle;
}

/**
 * OpenCode v2 (https://opencode.ai) headless engine.
 *
 * Invocation: `opencode run --format json [--model provider/model] [--session id]
 * --auto` with the prompt on stdin. v2 emits one JSON event per line:
 *
 *   step_start  → new assistant step
 *   text        → part.text, the step's answer text
 *   tool_use    → part.tool + part.state.input/output/status
 *   step_finish → tokens + cost for the step
 *
 * The last `text` event is the turn's answer. A tool event may arrive already
 * completed, so it produces both the use and its result.
 *
 * Resume: `--session <OpenCode session id>`; the id is read from the event
 * stream and returned as EngineResult.sessionId. A first turn lets OpenCode
 * mint one.
 *
 * Provider/model: OpenCode selectors are `provider/model[#variant]`; the registry
 * id is passed to `--model` unchanged. Provider credentials and definitions stay
 * in OpenCode's own config — Jinn layers only its MCP servers on top.
 */
export class OpenCodeEngine implements InterruptibleEngine {
  name = "opencode" as const;
  private liveProcesses = new Map<string, LiveProcess>();

  kill(sessionId: string, reason = "Interrupted"): void {
    const live = this.liveProcesses.get(sessionId);
    if (!live) return;
    live.terminationReason = reason;
    logger.info(`Killing OpenCode process for session ${sessionId}`);
    try {
      live.rl.close();
    } catch {
      /* ignore */
    }
    this.signalProcess(live.proc, "SIGTERM");
    setTimeout(() => {
      if (live.proc.exitCode === null) this.signalProcess(live.proc, "SIGKILL");
    }, 2000);
  }

  killAll(): void {
    for (const sessionId of this.liveProcesses.keys()) {
      this.kill(sessionId, "Interrupted: gateway shutting down");
    }
  }

  killIdle(): void {
    /* Batch engine: every live process is an in-flight turn. */
  }

  isAlive(sessionId: string): boolean {
    const live = this.liveProcesses.get(sessionId);
    return !!live && !live.proc.killed && live.proc.exitCode === null;
  }

  async run(opts: EngineRunOpts): Promise<EngineResult> {
    const trackingId = opts.sessionId || `opencode-${Date.now()}`;

    let prompt = opts.prompt;
    if (opts.systemPrompt && !opts.resumeSessionId) {
      prompt = opts.systemPrompt + "\n\n---\n\n" + prompt;
    }
    const bin = resolveBin("opencode", opts.bin);
    const args = this.buildRunArgs(opts);
    if (opts.mcpConfigPath) logger.debug("OpenCode engine ignores mcpConfigPath; it consumes resolvedMcp directly");

    const config = writeOpenCodeConfig(opts.resolvedMcp, trackingId, opts.skillMount);
    const cleanEnv = this.buildChildEnv(config);

    logger.info(
      `OpenCode engine starting: ${bin} --model ${opts.model ?? "(default)"}` +
        ` (resume: ${opts.resumeSessionId || "none"})`,
    );

    return this.spawnTurn(opts, { bin, args, prompt, env: cleanEnv, trackingId, config });
  }

  private spawnTurn(opts: EngineRunOpts, turn: PreparedTurn): Promise<EngineResult> {
    const { bin, args, prompt, env, trackingId, config } = turn;
    return new Promise((resolve, reject) => {
      const launch = spawnableCommand(bin, args);
      const proc = spawn(launch.command, launch.args, {
        ...launch.options,
        cwd: opts.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      deliverPrompt(proc, prompt, trackingId);

      const rl = readline.createInterface({ input: proc.stdout, terminal: false });
      const live: LiveProcess = {
        proc,
        rl,
        terminationReason: null,
        resultText: "",
        turnError: null,
        stderr: "",
        settled: false,
        resolve,
        sessionIdOut: opts.resumeSessionId || "",
        costUsd: 0,
        config,
      };
      this.liveProcesses.set(trackingId, live);

      const onStream = opts.onStream || null;
      rl.on("line", (line) => handleStreamLine(live, line, onStream));
      proc.stderr.on("data", (d: Buffer) => handleStderr(live, d));
      proc.on("close", (code) => this.settle(trackingId, code));
      proc.on("error", (err) => {
        const l = this.liveProcesses.get(trackingId);
        if (!l || l.settled) return;
        l.settled = true;
        cleanupOpenCodeConfig(l.config);
        this.liveProcesses.delete(trackingId);
        reject(new Error(`Failed to spawn OpenCode CLI: ${err.message}`));
      });
    });
  }

  private buildRunArgs(opts: EngineRunOpts): string[] {
    const args = ["run", "--format", "json", "--auto"];
    if (opts.model) args.push("--model", opts.model);
    if (opts.resumeSessionId) args.push("--session", opts.resumeSessionId);
    for (const attachment of opts.attachments ?? []) args.push("--file", attachment);
    // v2 has no effort flag; effort comes from the model variant in the id.
    if (opts.cliFlags?.length) args.push(...opts.cliFlags);
    return args;
  }

  private buildChildEnv(config: OpenCodeConfigHandle): Record<string, string> {
    const cleanEnv: Record<string, string> = {
      ...buildEngineChildEnv(process.env, { scrubClaudeCode: true, scrubCodex: true }),
      // Never let a turn write opencode.json into the user's project.
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    };
    if (config.attached) cleanEnv.OPENCODE_CONFIG = config.configPath;
    return cleanEnv;
  }

  private settle(trackingId: string, code: number | null): void {
    const live = this.liveProcesses.get(trackingId);
    if (!live || live.settled) return;
    live.settled = true;
    cleanupOpenCodeConfig(live.config);
    try {
      live.rl.close();
    } catch {
      /* ignore */
    }
    if (live.proc.exitCode === null) {
      try {
        live.proc.kill();
      } catch {
        /* ignore */
      }
    }
    this.liveProcesses.delete(trackingId);
    this.resolveOutcome(live, code);
  }

  private resolveOutcome(live: LiveProcess, code: number | null): void {
    if (live.terminationReason) {
      live.resolve({ sessionId: live.sessionIdOut, result: "", error: live.terminationReason });
      return;
    }
    if (live.resultText.trim()) {
      live.resolve({
        sessionId: live.sessionIdOut,
        result: live.resultText,
        ...(live.costUsd > 0 ? { cost: live.costUsd } : {}),
        ...(live.contextTokens !== undefined ? { contextTokens: live.contextTokens } : {}),
      });
      return;
    }
    const errMsg = live.turnError
      || (code === 0
        ? "OpenCode process exited successfully without a final assistant response"
        : `OpenCode process exited with code ${code}: ${live.stderr.slice(0, 500)}`);
    logger.error(errMsg);
    live.resolve({
      sessionId: live.sessionIdOut,
      result: "",
      ...(live.costUsd > 0 ? { cost: live.costUsd } : {}),
      error: errMsg,
    });
  }

  private signalProcess(proc: ChildProcess, signal: NodeJS.Signals): void {
    if (proc.exitCode !== null) return;
    try {
      if (process.platform !== "win32" && proc.pid) process.kill(-proc.pid, signal);
      else if (process.platform === "win32") killProcessTree(proc);
      else proc.kill(signal);
    } catch (err) {
      logger.debug(`Failed to send ${signal} to OpenCode process: ${err instanceof Error ? err.message : err}`);
    }
  }
}
