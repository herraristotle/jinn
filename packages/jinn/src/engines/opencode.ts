import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { EngineResult, EngineRunOpts, InterruptibleEngine } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { resolveBin } from "../shared/resolve-bin.js";
import { killProcessTree, spawnableCommand } from "../shared/windows-spawn.js";
import { buildEngineChildEnv } from "../shared/child-env.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";
import { cleanupOpenCodeConfig, writeOpenCodeMcpConfig, type OpenCodeConfigHandle } from "./opencode-mcp.js";

interface LiveProcess {
  proc: ChildProcess;
  rl: readline.Interface;
  terminationReason: string | null;
  resultText: string;
  turnError: string | null;
  stderr: string;
  settled: boolean;
  resolve: (res: EngineResult) => void;
  sessionIdOut: string;
  costUsd: number;
  contextTokens?: number;
  config: OpenCodeConfigHandle;
  hardTimeout?: NodeJS.Timeout;
}

const STDERR_MAX = 10 * 1024;
const TURN_TIMEOUT_MS = 14 * 24 * 60 * 60 * 1000;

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

    const args = ["run", "--format", "json", "--auto"];
    if (opts.model) args.push("--model", opts.model);
    if (opts.resumeSessionId) args.push("--session", opts.resumeSessionId);
    for (const attachment of opts.attachments ?? []) args.push("--file", attachment);
    // v2 has no effort flag; effort comes from the model variant in the id.
    if (opts.cliFlags?.length) args.push(...opts.cliFlags);
    if (opts.mcpConfigPath) logger.debug("OpenCode engine ignores mcpConfigPath; it consumes resolvedMcp directly");

    const config = writeOpenCodeMcpConfig(opts.resolvedMcp, trackingId);
    const cleanEnv: Record<string, string> = {
      ...buildEngineChildEnv(process.env, { scrubClaudeCode: true, scrubCodex: true }),
      // Never let a turn write opencode.json into the user's project.
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    };
    if (config.attached) cleanEnv.OPENCODE_CONFIG = config.configPath;

    logger.info(
      `OpenCode engine starting: ${bin} --model ${opts.model ?? "(default)"}` +
        ` (resume: ${opts.resumeSessionId || "none"})`,
    );

    return new Promise((resolve, reject) => {
      const launch = spawnableCommand(bin, args);
      const proc = spawn(launch.command, launch.args, {
        ...launch.options,
        cwd: opts.cwd,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      if (proc.stdin) {
        proc.stdin.on("error", (err: Error) => {
          logger.warn(`OpenCode engine could not write the prompt to stdin for ${trackingId}: ${err.message}`);
        });
        proc.stdin.end(prompt);
      } else {
        logger.error(`OpenCode engine spawned without a stdin pipe for ${trackingId}; the prompt cannot be delivered`);
      }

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
      live.hardTimeout = setTimeout(() => {
        const l = this.liveProcesses.get(trackingId);
        if (!l || l.settled) return;
        l.terminationReason = "OpenCode turn timed out";
        logger.warn(`OpenCode turn timed out for session ${trackingId}; terminating process`);
        this.signalProcess(l.proc, "SIGTERM");
        setTimeout(() => {
          if (l.proc.exitCode === null) this.signalProcess(l.proc, "SIGKILL");
        }, 2000).unref?.();
      }, TURN_TIMEOUT_MS);
      live.hardTimeout.unref?.();

      const onStream = opts.onStream || null;
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          logger.debug(`[opencode stream] unparseable line: ${trimmed.slice(0, 100)}`);
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        if (typeof parsed.sessionID === "string" && parsed.sessionID) live.sessionIdOut = parsed.sessionID;

        const part = parsed.part && typeof parsed.part === "object" && !Array.isArray(parsed.part)
          ? parsed.part as Record<string, unknown>
          : undefined;

        switch (parsed.type) {
          case "text": {
            const text = typeof part?.text === "string" ? part.text : "";
            if (!text) break;
            live.resultText = text;
            if (onStream) onStream({ type: "text", content: text });
            break;
          }
          case "tool_use": {
            if (!part || !onStream) break;
            const toolName = typeof part.tool === "string" ? part.tool : undefined;
            const state = part.state && typeof part.state === "object"
              ? part.state as Record<string, unknown>
              : {};
            const input = state.input && typeof state.input === "object" && !Array.isArray(state.input)
              ? state.input as Record<string, unknown>
              : {};
            const detail = input.command ?? input.path ?? input.file_path ?? input.pattern;
            onStream({
              type: "tool_use",
              content: toolName ? `${toolName}${typeof detail === "string" ? `: ${detail}` : ""}` : "Running tool",
              toolName,
              toolId: typeof part.id === "string" ? part.id : undefined,
            });
            const output = typeof state.output === "string" ? state.output : "";
            if (output && state.status === "completed") {
              const activityReceiptId = extractActivityReceiptId(output, { isError: false });
              onStream({
                type: "tool_result",
                content: output.slice(0, 1000),
                toolName,
                toolId: typeof part.id === "string" ? part.id : undefined,
                ...(activityReceiptId ? { activityReceiptId } : {}),
              });
            }
            break;
          }
          case "step_finish": {
            const cost = typeof part?.cost === "number" && Number.isFinite(part.cost) ? part.cost : 0;
            live.costUsd += cost;
            const tokens = part?.tokens && typeof part.tokens === "object" ? part.tokens as Record<string, unknown> : undefined;
            if (tokens) {
              const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache as Record<string, unknown> : {};
              const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
              const context = n(tokens.input) + n(cache.read) + n(cache.write);
              if (context > 0) live.contextTokens = context;
            }
            break;
          }
          case "error": {
            const err = parsed.error;
            const message = err && typeof err === "object"
              ? String((err as Record<string, unknown>).message ?? (err as Record<string, unknown>).name ?? "")
              : typeof err === "string" ? err : "";
            if (message) live.turnError = message;
            break;
          }
        }
      });

      proc.stderr.on("data", (d: Buffer) => {
        const chunk = d.toString();
        live.stderr = (live.stderr + chunk).slice(-STDERR_MAX);
        for (const l of chunk.trim().split("\n").filter(Boolean)) logger.debug(`[opencode stderr] ${l}`);
      });

      proc.on("close", (code) => this.settle(trackingId, code));
      proc.on("error", (err) => {
        const l = this.liveProcesses.get(trackingId);
        if (!l || l.settled) return;
        l.settled = true;
        this.clearTimers(l);
        cleanupOpenCodeConfig(l.config);
        this.liveProcesses.delete(trackingId);
        reject(new Error(`Failed to spawn OpenCode CLI: ${err.message}`));
      });
    });
  }

  private settle(trackingId: string, code: number | null): void {
    const live = this.liveProcesses.get(trackingId);
    if (!live || live.settled) return;
    live.settled = true;
    this.clearTimers(live);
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

  private clearTimers(live: LiveProcess): void {
    clearTimeout(live.hardTimeout);
    live.hardTimeout = undefined;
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
