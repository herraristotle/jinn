/**
 * Deltas the HEADLESS engine forwards to the UI for a parsed line, by raw stream.
 *
 * The headless engine consumes two streams that are NOT mutually ordered: grok's
 * stdout (answer text, real-time) and the transcript tail (tool lifecycle only,
 * lagging stdout by the poll interval).
 *
 * Answer text is streamed live from STDOUT so the user sees Grok's real message
 * type out as it is generated (Grok emits all reasoning first, then the answer text
 * as one contiguous run, then `end`). The SAME answer also appears in the transcript
 * as `agent_message_chunk`, so transcript text is dropped here to avoid emitting it
 * twice — and `resultText` is accumulated from stdout only. The canonical result is
 * reconciled against the streamed text at completion by identity (see
 * use-live-session `session:completed`), so a transcript `tool_use` that lands after
 * the streamed answer no longer renders a duplicate bubble. That identity holds per
 * ROW, not per turn: a tool card closes the current text row, so `resultText` restarts
 * there too and stays equal to the last streamed row rather than to the whole turn.
 * Tool lifecycle + context stream live from the transcript. Reasoning is already
 * dropped by `parseGrokJsonLine`.
 */
import type { StreamDelta } from "../shared/types.js";

export function grokVisibleDeltas(deltas: StreamDelta[], source: "stdout" | "transcript"): StreamDelta[] {
  return deltas.filter((delta) => {
    if (delta.type === "text" || delta.type === "text_snapshot") {
      // Live answer text comes from stdout; the transcript copy is a duplicate.
      return source === "stdout";
    }
    if (source === "transcript") {
      return delta.type === "tool_use" || delta.type === "tool_result" || delta.type === "context";
    }
    return true;
  });
}
