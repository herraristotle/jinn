/**
 * Claude PTY stream translation: hook payloads and parsed Anthropic SSE events
 * converted into the gateway's StreamDelta vocabulary. Pure functions, split
 * from claude-interactive.ts so stream mapping is separate from the PTY
 * engine's turn machinery.
 */
import type { StreamDelta } from "../shared/types.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";
import type { SseDataEvent } from "./sse-pty-proxy.js";

function asResponseRecord(response: unknown): Record<string, unknown> | undefined {
  return response && typeof response === "object" && !Array.isArray(response)
    ? response as Record<string, unknown>
    : undefined;
}

function receiptSourceFor(response: unknown, record: Record<string, unknown> | undefined): unknown {
  const responseText = Array.isArray(record?.content)
    ? (record.content as unknown[])
        .find((entry) => entry && typeof entry === "object" && (entry as Record<string, unknown>).type === "text")
    : undefined;
  return responseText && typeof responseText === "object"
    ? (responseText as Record<string, unknown>).text
    : response;
}

function hookIsError(h: Record<string, unknown>, record: Record<string, unknown> | undefined): boolean {
  return h.is_error === true || record?.isError === true || record?.is_error === true;
}

export function claudeHookToDeltas(h: Record<string, unknown>): StreamDelta[] {
  if (h.hook_event_name !== "PostToolUse") return [];
  const toolName = typeof h.tool_name === "string" ? h.tool_name : undefined;
  const response = h.tool_response;
  const responseRecord = asResponseRecord(response);
  const receiptSource = receiptSourceFor(response, responseRecord);
  const isError = hookIsError(h, responseRecord);
  const activityReceiptId = extractActivityReceiptId(receiptSource, { isError });
  const toolId = typeof h.tool_use_id === "string" && h.tool_use_id ? h.tool_use_id : undefined;
  return [{
    type: "tool_result",
    content: String(h.tool_name ?? ""),
    toolName,
    ...(toolId ? { toolId } : {}),
    ...(activityReceiptId ? { activityReceiptId } : {}),
  }];
}

/**
 * Translate one parsed Anthropic SSE `data:` event into StreamDeltas. This is the
 * live streaming source (replacing the old transcript tailer): word-by-word text
 * in true order, tool markers positioned correctly relative to text, and live
 * context tokens from message_start.usage.
 *  - message_start.usage         → `context` (input + cache_read + cache_creation)
 *  - content_block_start tool_use → `tool_use` marker (in-order with text)
 *  - content_block_delta text_delta → incremental `text` (word-by-word)
 * tool_result is NOT in the assistant SSE stream (tools run between messages); the
 * PostToolUse hook supplies that completion marker. input_json_delta / thinking
 * deltas are intentionally not surfaced to the chat pane.
 */
function messageStartDeltas(e: SseDataEvent): StreamDelta[] {
  const u = (e as any).message?.usage;
  if (!u) return [];
  const ctx = Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
  return ctx > 0 ? [{ type: "context", content: String(ctx) }] : [];
}

function contentBlockStartDeltas(e: SseDataEvent): StreamDelta[] {
  const block = (e as any).content_block;
  if (block?.type !== "tool_use") return [];
  const name = String(block.name ?? "tool");
  return [{ type: "tool_use", content: name, toolName: name, toolId: String(block.id ?? "") }];
}

function contentBlockDeltaDeltas(e: SseDataEvent): StreamDelta[] {
  const delta = (e as any).delta;
  if (delta?.type !== "text_delta" || typeof delta.text !== "string" || delta.text.length === 0) return [];
  return [{ type: "text", content: delta.text }];
}

export function sseEventToDeltas(e: SseDataEvent): StreamDelta[] {
  switch (e.type) {
    case "message_start":
      return messageStartDeltas(e);
    case "content_block_start":
      return contentBlockStartDeltas(e);
    case "content_block_delta":
      return contentBlockDeltaDeltas(e);
    default:
      return [];
  }
}

/** Claude Code runs auto-compaction (and `/compact`) as an ordinary API call through
 *  this same proxy — same tools, same sentinel system prompt — so it passes every
 *  tee gate and its summarizer output used to stream into the chat as one enormous
 *  `<analysis>…</analysis><summary>This session is being continued…</summary>`
 *  bubble. The reliable marker is that this is the one assistant message that OPENS
 *  with `<analysis>`, so hold each message's first characters until that is decided
 *  and drop the whole message when it matches. */
