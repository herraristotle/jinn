import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createHash } from "node:crypto";
import type { InterruptibleEngine, EngineRunOpts, EngineResult } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { resolveBin } from "../shared/resolve-bin.js";
import { killProcessTree, spawnableCommand } from "../shared/windows-spawn.js";
import { JINN_HOME } from "../shared/paths.js";
import { buildEngineChildEnv } from "../shared/child-env.js";
import { cleanupPiJinnMcpExtension, piJinnSessionEnv, writePiJinnMcpExtension, type PiMcpExtensionHandle } from "./pi-mcp.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";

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
  costUsd?: number;
  contextTokens?: number;
  hardTimeout?: NodeJS.Timeout;
  agentEndExitTimer?: NodeJS.Timeout;
  mcpExtension?: PiMcpExtensionHandle;
}

const STDERR_MAX = 10 * 1024; // 10KB rolling window for error reporting
const TURN_TIMEOUT_MS = 14 * 24 * 60 * 60 * 1000;
const AGENT_END_EXIT_GRACE_MS = 5000;

/**
 * OMP (oh-my-pi, https://github.com/can1357/oh-my-pi) run headlessly. OMP is a
 * Pi fork and speaks the same JSON event stream, so turn/extraction/resume
 * machinery mirrors pi.ts.
 *
 * Invocation: `omp --model <provider/id> -p --mode json [--thinking <lvl>] \
 *   --session-id <uuid> --session-dir <dir>` with the prompt on stdin.
 *
 * Pi emits one JSON event per stdout line and exits when the run ends. The final
 * assistant answer is the last `text` block of the last assistant message in the
 * terminating `agent_end` event — reasoning models (e.g. Gemma 4) also emit
 * `thinking` blocks, which we skip. Errors surface as an assistant message with
 * `stopReason === "error"` and an `errorMessage`; we propagate that as
 * EngineResult.error rather than swallowing it.
 *
 * Resume: OMP stores sessions under `--session-dir`, keyed by `--session-id`,
 * which OMP requires to be a lowercase UUID. A Jinn session id is not one, so
 * a first turn derives a stable UUID from it; later runs receive OMP's own id
 * in EngineResult.sessionId and resume that verbatim.
 *
 * Provider/model: OMP selectors are `provider/id`; the whole selector goes to
 * `--model`. OMP resolves the provider from its own config, so Jinn never
 * assumes a backend.
 */
/** Stable lowercase UUID for an OMP session derived from a Jinn session id. */
function stableUuid(seed: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(seed)) return seed;
  const h = createHash("sha1").update(`jinn-omp:${seed}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.toString("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class OmpEngine implements InterruptibleEngine {
  name = "omp" as const;
  private liveProcesses = new Map<string, LiveProcess>();

  kill(sessionId: string, reason = "Interrupted"): void {
    const live = this.liveProcesses.get(sessionId);
    if (!live) return;

    live.terminationReason = reason;
    logger.info(`Killing OMP process for session ${sessionId}`);

    try {
      live.rl.close();
    } catch {
      /* ignore */
    }

    this.signalProcess(live.proc, "SIGTERM");
    setTimeout(() => {
      if (live.proc.exitCode === null) {
        this.signalProcess(live.proc, "SIGKILL");
      }
    }, 2000);
  }

  killAll(): void {
    for (const sessionId of this.liveProcesses.keys()) {
      this.kill(sessionId, "Interrupted: gateway shutting down");
    }
  }

  /** Batch engine: no warm-PTY reuse, every live process is an in-flight turn.
   *  Nothing idle to recycle on org-reload — no-op. */
  killIdle(): void {
    /* no-op */
  }

  isAlive(sessionId: string): boolean {
    const live = this.liveProcesses.get(sessionId);
    return !!live && !live.proc.killed && live.proc.exitCode === null;
  }

  async run(opts: EngineRunOpts): Promise<EngineResult> {
    const trackingId = opts.sessionId || `omp-${Date.now()}`;
    // OMP rejects non-UUID session ids. Resumes pass OMP's captured id back
    // in; a first turn derives a stable UUID from the Jinn session id.
    const ompSessionId = opts.resumeSessionId || stableUuid(trackingId);

    let prompt = opts.prompt;
    if (opts.systemPrompt && !opts.resumeSessionId) {
      prompt = opts.systemPrompt + "\n\n---\n\n" + prompt;
    }
    if (opts.attachments?.length) {
      prompt += "\n\nAttached files:\n" + opts.attachments.map((a) => `- ${a}`).join("\n");
    }

    const bin = resolveBin("omp", opts.bin);

    // OMP accepts the registry's full `provider/id` selector; omitting --model
    // lets OMP use the provider/model from its own config.
    const model = opts.model;

    // Isolate each session's OMP state so resumes are deterministic and
    // concurrent sessions never clobber each other.
    const sessionDir = path.join(JINN_HOME, "sessions", trackingId, "omp-session");
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
    } catch (err) {
      logger.error(`OmpEngine failed to create session dir ${sessionDir}: ${err instanceof Error ? err.message : err}`);
    }

    const args: string[] = [];
    const mcpExtension = writePiJinnMcpExtension(opts.resolvedMcp, trackingId);
    if (model) args.push("--model", model);
    args.push("-p", "--mode", "json");
    // Effort → Pi thinking level. Only reasoning-capable models ever carry an
    // effort level (the registry exposes effortLevels for those models only), so
    // passing it through verbatim is safe — mirrors codex/claude.
    if (opts.effortLevel && opts.effortLevel !== "default") {
      args.push("--thinking", opts.effortLevel);
    }
    args.push("--session-id", ompSessionId, "--session-dir", sessionDir);
    if (mcpExtension.attached) args.push("--extension", mcpExtension.extensionPath);
    if (opts.cliFlags?.length) args.push(...opts.cliFlags);
    // The prompt goes over stdin, never argv: OMP reads any dash-leading token as
    // an option and has no `--` separator to escape it.

    logger.info(
      `OMP engine starting: ${bin} --model ${model ?? "(default)"}` +
        `${opts.effortLevel && opts.effortLevel !== "default" ? ` --thinking ${opts.effortLevel}` : ""}` +
        ` (resume: ${opts.resumeSessionId || "none"})`,
    );

    const cleanEnv = { ...this.buildCleanEnv(trackingId), ...piJinnSessionEnv(opts.resolvedMcp) };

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
        // A prompt written to a pi that has already died raises EPIPE here; the
        // close handler below reports the real failure, so surface it and move on.
        proc.stdin.on("error", (err: Error) => {
          logger.warn(`OMP engine could not write the prompt to stdin for session ${trackingId}: ${err.message}`);
        });
        proc.stdin.write(prompt);
        proc.stdin.end();
      } else {
        logger.error(`OMP engine spawned without a stdin pipe for session ${trackingId}; the prompt cannot be delivered`);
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
        sessionIdOut: ompSessionId,
        mcpExtension,
      };
      this.liveProcesses.set(trackingId, live);
      live.hardTimeout = setTimeout(() => {
        const l = this.liveProcesses.get(trackingId);
        if (!l || l.settled) return;
        l.terminationReason = "OMP turn timed out";
        logger.warn(`OMP turn timed out for session ${trackingId}; terminating process`);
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
          logger.debug(`[omp stream] unparseable line: ${trimmed.slice(0, 100)}`);
          return;
        }
        if (!parsed || typeof parsed !== "object") return;

        switch (parsed.type) {
          case "message_update": {
            // Best-effort live delta for the UI; the authoritative answer comes
            // from agent_end below.
            const delta = this.extractDelta(parsed);
            if (delta && onStream) onStream({ type: "text", content: delta });
            break;
          }
          case "tool_execution_start": {
            if (onStream) {
              onStream({
                type: "tool_use",
                content: this.describeTool(parsed),
                toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
                toolId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined,
              });
            }
            break;
          }
          case "tool_execution_end": {
            if (onStream) {
              const result = parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
                ? parsed.result as Record<string, unknown>
                : undefined;
              const text = this.toolResultText(parsed);
              const activityReceiptId = extractActivityReceiptId(text, {
                isError: parsed.isError === true || result?.isError === true || result?.is_error === true,
              });
              onStream({
                type: "tool_result",
                content: text,
                toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
                toolId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined,
                ...(activityReceiptId ? { activityReceiptId } : {}),
              });
            }
            break;
          }
          case "auto_retry_start": {
            logger.debug(
              `[omp] auto-retry ${parsed.attempt}/${parsed.maxAttempts}: ${String(parsed.errorMessage ?? "").slice(0, 200)}`,
            );
            break;
          }
          case "message_end": {
            this.recordUsage(live, parsed.message);
            break;
          }
          case "agent_end": {
            const { text, error } = this.extractFromMessages(parsed.messages);
            if (text) live.resultText = text;
            if (error) live.turnError = error;
            if (live.agentEndExitTimer) clearTimeout(live.agentEndExitTimer);
            live.agentEndExitTimer = setTimeout(() => {
              const l = this.liveProcesses.get(trackingId);
              if (!l || l.settled || l.proc.exitCode !== null) return;
              logger.warn(`OMP emitted agent_end for session ${trackingId} but did not exit; terminating process`);
              this.signalProcess(l.proc, "SIGTERM");
              setTimeout(() => {
                if (l.proc.exitCode === null) this.signalProcess(l.proc, "SIGKILL");
              }, 2000).unref?.();
            }, AGENT_END_EXIT_GRACE_MS);
            live.agentEndExitTimer.unref?.();
            break;
          }
        }
      });

      proc.stderr.on("data", (d: Buffer) => {
        const chunk = d.toString();
        live.stderr = (live.stderr + chunk).slice(-STDERR_MAX);
        for (const l of chunk.trim().split("\n").filter(Boolean)) logger.debug(`[omp stderr] ${l}`);
      });

      proc.on("close", (code) => this.settle(trackingId, code));

      proc.on("error", (err) => {
        const l = this.liveProcesses.get(trackingId);
        if (!l || l.settled) return;
        l.settled = true;
        this.clearTimers(l);
        cleanupPiJinnMcpExtension(l.mcpExtension);
        this.liveProcesses.delete(trackingId);
        reject(new Error(`Failed to spawn OMP agent CLI: ${err.message}`));
      });
    });
  }

  /** Resolve a live run exactly once, mirroring Codex's close semantics. */
  private settle(trackingId: string, code: number | null): void {
    const live = this.liveProcesses.get(trackingId);
    if (!live || live.settled) return;
    live.settled = true;
    this.clearTimers(live);
    cleanupPiJinnMcpExtension(live.mcpExtension);

    try {
      live.rl.close();
    } catch {
      /* ignore */
    }
    // `close` should mean the child is gone, but keep this defensive guard for
    // abnormal streams/errors where settle() is called before exit accounting lands.
    if (live.proc.exitCode === null) {
      try {
        live.proc.kill();
      } catch {
        /* ignore */
      }
    }
    this.liveProcesses.delete(trackingId);

    const result = live.resultText;

    if (live.terminationReason) {
      live.resolve({ sessionId: live.sessionIdOut, result: "", error: live.terminationReason });
      return;
    }
    // A non-empty answer means the turn succeeded even if a benign error item
    // also appeared — don't surface it as a failure.
    if (result.trim()) {
      live.resolve({
        sessionId: live.sessionIdOut,
        result,
        ...(live.costUsd !== undefined ? { cost: live.costUsd } : {}),
        ...(live.contextTokens !== undefined ? { contextTokens: live.contextTokens } : {}),
        error: undefined,
      });
      return;
    }

    const errMsg = live.turnError
      || (code === 0
        ? "OMP process exited successfully without a final assistant response"
        : `OMP process exited with code ${code}: ${live.stderr.slice(0, 500)}`);
    logger.error(errMsg);
    live.resolve({ sessionId: live.sessionIdOut, result, error: errMsg });
  }

  private clearTimers(live: LiveProcess): void {
    if (live.hardTimeout) clearTimeout(live.hardTimeout);
    if (live.agentEndExitTimer) clearTimeout(live.agentEndExitTimer);
    live.hardTimeout = undefined;
    live.agentEndExitTimer = undefined;
  }

  /**
   * OMP reports per-message usage. Keep the latest assistant message's context
   * size (input + cache) and its billed cost, the same accounting the gateway
   * expects from engines that expose usage.
   */
  private recordUsage(live: LiveProcess, message: unknown): void {
    if (!message || typeof message !== "object") return;
    const msg = message as Record<string, unknown>;
    if (msg.role !== "assistant") return;
    const usage = msg.usage;
    if (!usage || typeof usage !== "object") return;
    const u = usage as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const cache = u.cacheRead !== undefined || u.cacheWrite !== undefined
      ? u
      : (u.cache && typeof u.cache === "object" ? u.cache as Record<string, unknown> : {});
    const context = num(u.input) + num(cache.cacheRead ?? u.cacheRead) + num(cache.cacheWrite ?? u.cacheWrite);
    if (context > 0) live.contextTokens = context;
    const cost = u.cost;
    if (cost && typeof cost === "object") {
      const total = num((cost as Record<string, unknown>).total);
      if (total > 0) live.costUsd = total;
    }
  }

  /**
   * Extract the final assistant answer + any error from an `agent_end` messages[]
   * array. The answer is the last non-empty `text` content block across assistant
   * messages (reasoning `thinking` blocks are ignored).
   */
  private extractFromMessages(messages: unknown): { text: string; error: string | null } {
    let text = "";
    let error: string | null = null;
    if (!Array.isArray(messages)) return { text, error };

    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      const msg = m as Record<string, unknown>;
      if (msg.role !== "assistant") continue;

      if (msg.stopReason === "error" && typeof msg.errorMessage === "string") {
        error = msg.errorMessage;
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
            const t = (block as Record<string, unknown>).text;
            if (typeof t === "string" && t) text = t; // last non-empty text block wins
          }
        }
      }
    }
    return { text, error };
  }

  /** Pull a streaming text delta out of a json-mode message_update (tolerant of shape). */
  private extractDelta(parsed: Record<string, unknown>): string {
    const d = parsed.delta;
    if (typeof d === "string") return d;
    if (d && typeof d === "object" && typeof (d as Record<string, unknown>).text === "string") {
      return (d as Record<string, unknown>).text as string;
    }
    const ev = parsed.event;
    if (ev && typeof ev === "object" && typeof (ev as Record<string, unknown>).delta === "string") {
      return (ev as Record<string, unknown>).delta as string;
    }
    const ame = parsed.assistantMessageEvent;
    if (ame && typeof ame === "object" && typeof (ame as Record<string, unknown>).delta === "string") {
      return (ame as Record<string, unknown>).delta as string;
    }
    return "";
  }

  /** Human-readable summary of a tool_execution_start event for live streaming. */
  private describeTool(parsed: Record<string, unknown>): string {
    const name = typeof parsed.toolName === "string" ? parsed.toolName : "tool";
    const args = parsed.args;
    if (args && typeof args === "object") {
      const a = args as Record<string, unknown>;
      const detail = a.command ?? a.path ?? a.file_path;
      if (typeof detail === "string") return `${name}: ${detail}`;
    }
    return `Running ${name}`;
  }

  /** Extract a short text summary from a tool_execution_end result payload. */
  private toolResultText(parsed: Record<string, unknown>): string {
    const r = parsed.result;
    if (r && typeof r === "object" && Array.isArray((r as Record<string, unknown>).content)) {
      const content = (r as Record<string, unknown>).content as unknown[];
      const t = content.find((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text");
      if (t && typeof (t as Record<string, unknown>).text === "string") {
        return ((t as Record<string, unknown>).text as string).slice(0, 500);
      }
    }
    return "";
  }

  private buildCleanEnv(sessionId?: string): Record<string, string> {
    const cleanEnv = buildEngineChildEnv(process.env, { scrubClaudeCode: true, scrubCodex: true });
    if (sessionId) cleanEnv.JINN_SESSION_ID = sessionId;
    return cleanEnv;
  }

  private signalProcess(proc: ChildProcess, signal: NodeJS.Signals): void {
    if (proc.exitCode !== null) return;
    try {
      if (process.platform !== "win32" && proc.pid) {
        process.kill(-proc.pid, signal);
      } else if (process.platform === "win32") {
        killProcessTree(proc);
      } else {
        proc.kill(signal);
      }
    } catch (err) {
      logger.debug(`Failed to send ${signal} to OMP process: ${err instanceof Error ? err.message : err}`);
    }
  }
}
