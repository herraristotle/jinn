/**
 * Connector transport-metadata merging: a transport adapter may add its own
 * fields to a session's transportMeta but never overwrite Jinn's internal
 * bookkeeping keys (engine override, sync cursors, delegation tracking).
 * Engine thread ids are deliberately not among them — they live in the typed
 * engineSessions column the registry owns, out of reach of any connector
 * merge. Extracted from manager.ts so the merge contract has one home.
 */
import type { IncomingMessage, Session } from "../shared/types.js";

export function mergeTransportMeta(
  existing: Session["transportMeta"],
  incoming: IncomingMessage["transportMeta"],
): Session["transportMeta"] {
  const baseExisting = (existing && typeof existing === "object" && !Array.isArray(existing))
    ? (existing as Record<string, unknown>)
    : {};
  const baseIncoming = (incoming && typeof incoming === "object" && !Array.isArray(incoming))
    ? (incoming as Record<string, unknown>)
    : {};

  const merged: Record<string, unknown> = { ...baseExisting, ...baseIncoming };

  // Preserve Jinn internal keys from being overwritten by transport adapters.
  // Engine thread ids are not among them: they live in the typed engineSessions
  // column the registry owns, out of reach of any connector merge.
  for (const key of [
    "engineOverride",
    "claudeSyncSince",
    "engineSyncTarget",
    "engineSyncSince",
    "transcriptSyncedThrough",
    "delegationCompletionTracked",
    "delegationCompletionContract",
  ]) {
    if (baseExisting[key] !== undefined) merged[key] = baseExisting[key];
  }

  return merged as any;
}

