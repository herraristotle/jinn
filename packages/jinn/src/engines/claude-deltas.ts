/**
 * Claude PTY stream translation: hook payloads and parsed Anthropic SSE events
 * converted into the gateway's StreamDelta vocabulary. Pure functions, split
 * from claude-interactive.ts so stream mapping is separate from the PTY
 * engine's turn machinery.
 */
import type { StreamDelta } from "../shared/types.js";
import { extractActivityReceiptId } from "../shared/activity-receipts.js";
import type { SseDataEvent } from "./sse-pty-proxy.js";

export function claudeHookToDeltas(h: Record<string, unknown>): StreamDelta[] {
  if (h.hook_event_name !== "PostToolUse") return [];
  const toolName = typeof h.tool_name === "string" ? h.tool_name : undefined;
  const response = h.tool_response;
  const responseRecord = response && typeof response === "object" && !Array.isArray(response)
    ? response as Record<string, unknown>
    : undefined;
  const responseText = Array.isArray(responseRecord?.content)
    ? (responseRecord.content as unknown[])
        .find((entry) => entry && typeof entry === "object" && (entry as Record<string, unknown>).type === "text")
    : undefined;
  const receiptSource = responseText && typeof responseText === "object"
    ? (responseText as Record<string, unknown>).text
    : response;
  const isError = h.is_error === true || responseRecord?.isError === true || responseRecord?.is_error === true;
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
export function sseEventToDeltas(e: SseDataEvent): StreamDelta[] {
  switch (e.type) {
    case "message_start": {
      const u = (e as any).message?.usage;
      if (!u) return [];
      const ctx = Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
      return ctx > 0 ? [{ type: "context", content: String(ctx) }] : [];
    }
    case "content_block_start": {
      const cb = (e as any).content_block;
      if (cb?.type === "tool_use") {
        return [{ type: "tool_use", content: String(cb.name ?? "tool"), toolName: String(cb.name ?? "tool"), toolId: String(cb.id ?? "") }];
      }
      return [];
    }
    case "content_block_delta": {
      const d = (e as any).delta;
      if (d?.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
        return [{ type: "text", content: d.text }];
      }
      return [];
    }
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
