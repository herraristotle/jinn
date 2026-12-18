/**
 * OpenCode's stdio streams and the JSON event lines they carry: prompt
 * delivery, the rolling stderr window, and dispatch of each event into the
 * handler that records its effect on the live run. Process control — spawn,
 * interrupt, settle — stays in opencode.ts, which wires these callbacks.
 */
import type { ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { EngineResult, StreamDelta } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";
import type { OpenCodeConfigHandle } from "./opencode-mcp.js";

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
  costUsd: number;
  contextTokens?: number;
  config: OpenCodeConfigHandle;
}

/** The caller's stream callback, or null when the caller does not stream. */
export type OnStream = ((delta: StreamDelta) => void) | null;

const STDERR_MAX = 10 * 1024;

export function deliverPrompt(proc: ChildProcess, prompt: string, trackingId: string): void {
  if (proc.stdin) {
    proc.stdin.on("error", (err: Error) => {
      logger.warn(`OpenCode engine could not write the prompt to stdin for ${trackingId}: ${err.message}`);
    });
    proc.stdin.end(prompt);
  } else {
    logger.error(`OpenCode engine spawned without a stdin pipe for ${trackingId}; the prompt cannot be delivered`);
  }
}

export function handleStderr(live: LiveProcess, d: Buffer): void {
  const chunk = d.toString();
  live.stderr = (live.stderr + chunk).slice(-STDERR_MAX);
  for (const l of chunk.trim().split("\n").filter(Boolean)) logger.debug(`[opencode stderr] ${l}`);
}

export function handleStreamLine(live: LiveProcess, line: string, onStream: OnStream): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  const parsed = parseEventLine(trimmed);
  if (!parsed) return;
  captureSessionId(live, parsed);
  const part = parsed.part && typeof parsed.part === "object" && !Array.isArray(parsed.part)
    ? parsed.part as Record<string, unknown>
    : undefined;
  switch (parsed.type) {
    case "text":
      applyTextEvent(live, part, onStream);
      break;
    case "tool_use":
      applyToolEvent(part, onStream);
      break;
    case "step_finish":
      applyStepFinishEvent(live, part);
      break;
    case "error":
      applyErrorEvent(live, parsed);
      break;
  }
}

function parseEventLine(trimmed: string): Record<string, unknown> | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    logger.debug(`[opencode stream] unparseable line: ${trimmed.slice(0, 100)}`);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  return parsed;
}

function captureSessionId(live: LiveProcess, parsed: Record<string, unknown>): void {
  if (typeof parsed.sessionID === "string" && parsed.sessionID) live.sessionIdOut = parsed.sessionID;
}

function applyTextEvent(live: LiveProcess, part: Record<string, unknown> | undefined, onStream: OnStream): void {
  const text = typeof part?.text === "string" ? part.text : "";
  if (!text) return;
  live.resultText = text;
  if (onStream) onStream({ type: "text", content: text });
}

function applyToolEvent(part: Record<string, unknown> | undefined, onStream: OnStream): void {
  if (!part || !onStream) return;
  const toolName = typeof part.tool === "string" ? part.tool : undefined;
  const toolId = typeof part.id === "string" ? part.id : undefined;
  const state = part.state && typeof part.state === "object"
    ? part.state as Record<string, unknown>
    : {};
  onStream({
    type: "tool_use",
    content: toolUseContent(state, toolName),
    toolName,
    toolId,
  });
  emitToolResult(state, toolName, toolId, onStream);
}

function toolUseContent(
  state: Record<string, unknown>,
  toolName: string | undefined,
): string {
  const input = state.input && typeof state.input === "object" && !Array.isArray(state.input)
    ? state.input as Record<string, unknown>
    : {};
  const detail = input.command ?? input.path ?? input.file_path ?? input.pattern;
  if (!toolName) return "Running tool";
  return typeof detail === "string" ? `${toolName}: ${detail}` : toolName;
}

function emitToolResult(
  state: Record<string, unknown>,
  toolName: string | undefined,
  toolId: string | undefined,
  onStream: (delta: StreamDelta) => void,
): void {
  const output = typeof state.output === "string" ? state.output : "";
  if (!output || state.status !== "completed") return;
  const activityReceiptId = extractActivityReceiptId(output, { isError: false });
  onStream({
    type: "tool_result",
    content: output.slice(0, 1000),
    toolName,
    toolId,
    ...(activityReceiptId ? { activityReceiptId } : {}),
  });
}

function applyStepFinishEvent(live: LiveProcess, part: Record<string, unknown> | undefined): void {
  const cost = typeof part?.cost === "number" && Number.isFinite(part.cost) ? part.cost : 0;
  live.costUsd += cost;
  const context = stepContextTokens(part);
  if (context > 0) live.contextTokens = context;
}

function stepContextTokens(part: Record<string, unknown> | undefined): number {
  const tokens = part?.tokens && typeof part.tokens === "object" ? part.tokens as Record<string, unknown> : undefined;
  if (!tokens) return 0;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache as Record<string, unknown> : {};
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return n(tokens.input) + n(cache.read) + n(cache.write);
}

function applyErrorEvent(live: LiveProcess, parsed: Record<string, unknown>): void {
  const err = parsed.error;
  const message = err && typeof err === "object"
    ? String((err as Record<string, unknown>).message ?? (err as Record<string, unknown>).name ?? "")
    : typeof err === "string" ? err : "";
  if (message) live.turnError = message;
}
