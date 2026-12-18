/**
 * OMP's stdio streams and the JSON event lines they carry: prompt delivery,
 * the rolling stderr window, and dispatch of each event into the handler that
 * records its effect on the live run. Process control — spawn, interrupt,
 * settle — stays in omp.ts, which wires these callbacks.
 */
import type { ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { EngineResult, EngineRunOpts } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";
import type { PiMcpExtensionHandle } from "./pi-mcp.js";
import { extractFromMessages } from "./omp-turn.js";

export interface LiveProcess {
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
  agentEndExitTimer?: NodeJS.Timeout;
  mcpExtension?: PiMcpExtensionHandle;
}

export type StreamSink = NonNullable<EngineRunOpts["onStream"]> | null;

const STDERR_MAX = 10 * 1024; // 10KB rolling window for error reporting

/** Deliver the prompt. A prompt written to a pi that has already died raises
 *  EPIPE here; the close handler reports the real failure, so surface it and
 *  move on. */
export function writePrompt(proc: ChildProcess, prompt: string, trackingId: string): void {
  if (proc.stdin) {
    proc.stdin.on("error", (err: Error) => {
      logger.warn(`OMP engine could not write the prompt to stdin for session ${trackingId}: ${err.message}`);
    });
    proc.stdin.write(prompt);
    proc.stdin.end();
  } else {
    logger.error(`OMP engine spawned without a stdin pipe for session ${trackingId}; the prompt cannot be delivered`);
  }
}

export function onStderr(live: LiveProcess, d: Buffer): void {
  const chunk = d.toString();
  live.stderr = (live.stderr + chunk).slice(-STDERR_MAX);
  for (const l of chunk.trim().split("\n").filter(Boolean)) logger.debug(`[omp stderr] ${l}`);
}

export function handleStreamLine(
  line: string,
  live: LiveProcess,
  onStream: StreamSink,
  armExitTimer: () => void,
): void {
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

  dispatchEvent(parsed, live, onStream, armExitTimer);
}

/** Unknown event types fall through the switch untouched, as before. */
function dispatchEvent(
  parsed: Record<string, unknown>,
  live: LiveProcess,
  onStream: StreamSink,
  armExitTimer: () => void,
): void {
  switch (parsed.type) {
    case "message_update": {
      onMessageUpdate(parsed, onStream);
      break;
    }
    case "tool_execution_start": {
      onToolExecutionStart(parsed, onStream);
      break;
    }
    case "tool_execution_end": {
      onToolExecutionEnd(parsed, onStream);
      break;
    }
    case "auto_retry_start": {
      onAutoRetryStart(parsed);
      break;
    }
    case "message_end": {
      recordUsage(live, parsed.message);
      break;
    }
    case "agent_end": {
      onAgentEnd(live, parsed, armExitTimer);
      break;
    }
  }
}

function onMessageUpdate(parsed: Record<string, unknown>, onStream: StreamSink): void {
  // Best-effort live delta for the UI; the authoritative answer comes from
  // the agent_end handler.
  const delta = extractDelta(parsed);
  if (delta && onStream) onStream({ type: "text", content: delta });
}

function onToolExecutionStart(parsed: Record<string, unknown>, onStream: StreamSink): void {
  if (!onStream) return;
  onStream({
    type: "tool_use",
    content: describeTool(parsed),
    toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
    toolId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined,
  });
}

function onToolExecutionEnd(parsed: Record<string, unknown>, onStream: StreamSink): void {
  if (!onStream) return;
  const text = toolResultText(parsed);
  const activityReceiptId = extractReceiptId(parsed, text);
  onStream({
    type: "tool_result",
    content: text,
    toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
    toolId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined,
    ...(activityReceiptId ? { activityReceiptId } : {}),
  });
}

function extractReceiptId(parsed: Record<string, unknown>, text: string): string | undefined {
  const result = parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
    ? parsed.result as Record<string, unknown>
    : undefined;
  return extractActivityReceiptId(text, {
    isError: parsed.isError === true || result?.isError === true || result?.is_error === true,
  });
}

function onAutoRetryStart(parsed: Record<string, unknown>): void {
  logger.debug(
    `[omp] auto-retry ${parsed.attempt}/${parsed.maxAttempts}: ${String(parsed.errorMessage ?? "").slice(0, 200)}`,
  );
}

function onAgentEnd(live: LiveProcess, parsed: Record<string, unknown>, armExitTimer: () => void): void {
  const { text, error } = extractFromMessages(parsed.messages);
  if (text) live.resultText = text;
  if (error) live.turnError = error;
  armExitTimer();
}

/**
 * OMP reports per-message usage. Keep the latest assistant message's context
 * size (input + cache) and its billed cost, the same accounting the gateway
 * expects from engines that expose usage.
 */
function recordUsage(live: LiveProcess, message: unknown): void {
  if (!message || typeof message !== "object") return;
  const msg = message as Record<string, unknown>;
  if (msg.role !== "assistant") return;
  const usage = msg.usage;
  if (!usage || typeof usage !== "object") return;
  const u = usage as Record<string, unknown>;

  const context = contextTokensOf(u);
  if (context > 0) live.contextTokens = context;

  const cost = costUsdOf(u);
  if (cost !== undefined) live.costUsd = cost;
}

/** Input + cache reads + cache writes. OMP reports cache either flat on the
 *  usage object or nested under `cache`, so tolerate both shapes. */
function contextTokensOf(u: Record<string, unknown>): number {
  const cache = u.cacheRead !== undefined || u.cacheWrite !== undefined
    ? u
    : (u.cache && typeof u.cache === "object" ? u.cache as Record<string, unknown> : {});
  return finiteNum(u.input) + finiteNum(cache.cacheRead ?? u.cacheRead) + finiteNum(cache.cacheWrite ?? u.cacheWrite);
}

/** The billed cost total, when OMP reported a cost object. */
function costUsdOf(u: Record<string, unknown>): number | undefined {
  const cost = u.cost;
  if (!cost || typeof cost !== "object") return undefined;
  const total = finiteNum((cost as Record<string, unknown>).total);
  return total > 0 ? total : undefined;
}

/** Usage fields read as zero unless they carry a finite number. */
function finiteNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Pull a streaming text delta out of a json-mode message_update (tolerant of shape). */
function extractDelta(parsed: Record<string, unknown>): string {
  const d = parsed.delta;
  if (typeof d === "string") return d;
  if (d && typeof d === "object" && typeof (d as Record<string, unknown>).text === "string") {
    return (d as Record<string, unknown>).text as string;
  }
  return eventDelta(parsed.event) ?? eventDelta(parsed.assistantMessageEvent) ?? "";
}

/** The `delta` string of an event-shaped variant, when present. */
function eventDelta(v: unknown): string | null {
  if (v && typeof v === "object" && typeof (v as Record<string, unknown>).delta === "string") {
    return (v as Record<string, unknown>).delta as string;
  }
  return null;
}

/** Human-readable summary of a tool_execution_start event for live streaming. */
function describeTool(parsed: Record<string, unknown>): string {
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
function toolResultText(parsed: Record<string, unknown>): string {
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
