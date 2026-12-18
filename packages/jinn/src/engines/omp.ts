import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { InterruptibleEngine, EngineRunOpts, EngineResult } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { resolveBin } from "../shared/resolve-bin.js";
import { killProcessTree, spawnableCommand } from "../shared/windows-spawn.js";
import { JINN_HOME } from "../shared/paths.js";
import { buildEngineChildEnv } from "../shared/child-env.js";
import { cleanupPiJinnMcpExtension, piJinnSessionEnv, writePiJinnMcpExtension, type PiMcpExtensionHandle } from "./pi-mcp.js";
import { buildArgs, buildPrompt, stableUuid } from "./omp-turn.js";
import { handleStreamLine, onStderr, writePrompt, type LiveProcess, type StreamSink } from "./omp-stream.js";

interface RunSetup {
  trackingId: string;
  ompSessionId: string;
  prompt: string;
  bin: string;
  args: string[];
  cwd: string;
  cleanEnv: Record<string, string>;
  mcpExtension: PiMcpExtensionHandle;
  onStream: StreamSink;
}

const AGENT_END_EXIT_GRACE_MS = 5000;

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
    const prompt = buildPrompt(opts);
    const bin = resolveBin("omp", opts.bin);

    // Isolate each session's OMP state so resumes are deterministic and
    // concurrent sessions never clobber each other.
    const sessionDir = path.join(JINN_HOME, "sessions", trackingId, "omp-session");
    this.ensureSessionDir(sessionDir);

    const mcpExtension = writePiJinnMcpExtension(opts.resolvedMcp, trackingId);
    const args = buildArgs(opts, ompSessionId, sessionDir, mcpExtension);
    this.logStart(opts, bin);

    const cleanEnv = { ...this.buildCleanEnv(trackingId), ...piJinnSessionEnv(opts.resolvedMcp) };

    return this.spawnRun({
      trackingId,
      ompSessionId,
      prompt,
      bin,
      args,
      cwd: opts.cwd,
      cleanEnv,
      mcpExtension,
      onStream: opts.onStream || null,
    });
  }

  private ensureSessionDir(sessionDir: string): void {
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
    } catch (err) {
      logger.error(`OmpEngine failed to create session dir ${sessionDir}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private logStart(opts: EngineRunOpts, bin: string): void {
    logger.info(
      `OMP engine starting: ${bin} --model ${opts.model ?? "(default)"}` +
        `${opts.effortLevel && opts.effortLevel !== "default" ? ` --thinking ${opts.effortLevel}` : ""}` +
        ` (resume: ${opts.resumeSessionId || "none"})`,
    );
  }

  private spawnRun(setup: RunSetup): Promise<EngineResult> {
    // Executor form: the repo's ES2022 lib has no Promise.withResolvers.
    return new Promise((resolve, reject) => {
      const { trackingId, ompSessionId, prompt, bin, args, cwd, cleanEnv, mcpExtension, onStream } = setup;
      const launch = spawnableCommand(bin, args);
      const proc = spawn(launch.command, launch.args, {
        ...launch.options,
        cwd,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      writePrompt(proc, prompt, trackingId);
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

      rl.on("line", (line) => handleStreamLine(line, live, onStream, () => this.armAgentEndExitTimer(live, trackingId)));
      proc.stderr.on("data", (d: Buffer) => onStderr(live, d));
      proc.on("close", (code) => this.settle(trackingId, code));
      proc.on("error", (err) => this.onSpawnError(trackingId, err, reject));
    });
  }

  private onSpawnError(trackingId: string, err: Error, reject: (reason?: unknown) => void): void {
    const l = this.liveProcesses.get(trackingId);
    if (!l || l.settled) return;
    l.settled = true;
    this.clearTimers(l);
    cleanupPiJinnMcpExtension(l.mcpExtension);
    this.liveProcesses.delete(trackingId);
    reject(new Error(`Failed to spawn OMP agent CLI: ${err.message}`));
  }

  /** OMP should exit once it emits agent_end; a child that lingers past the
   *  grace period is terminated so the turn can settle instead of hanging. */
  private armAgentEndExitTimer(live: LiveProcess, trackingId: string): void {
    clearTimeout(live.agentEndExitTimer);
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
    this.resolveRun(live, code);
  }

  private resolveRun(live: LiveProcess, code: number | null): void {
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
    clearTimeout(live.agentEndExitTimer);
    live.agentEndExitTimer = undefined;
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
