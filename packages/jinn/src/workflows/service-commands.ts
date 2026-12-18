import type { WorkflowDeciderAuthority } from "./approval-gate.js";
import type { JsonValue } from "./model.js";

/**
 * The command payloads WorkflowService accepts — one interface per mutating
 * verb (start, rerun, decide, retry, call). Kept beside the service rather
 * than inside it so service.ts reads as behaviour instead of as its own type
 * sheet; it re-exports these names, so importers still reach them from
 * `./service.js`.
 */
export interface StartWorkflowRunInput {
  workflowId: string;
  input: Record<string, JsonValue>;
  idempotencyKey?: string;
  /** Bind this manual run to an existing Todo, exactly as a `todo-status`
   *  trigger would — its gates mirror onto that Todo. Omit for an unbound run. */
  todoId?: string;
  /** The session asking for the run. When it turns out to be a live Workflow
   *  attempt the run is guarded and parented like a Workflow Call; every other
   *  session — an operator, a cron run — starts an unparented run as before. */
  callerSessionId?: string;
}
export interface RerunWorkflowInput {
  workflowId: string;
  runId: string;
  definition: "original" | "current";
  idempotencyKey: string;
}
export interface DecideWorkflowApprovalInput {
  workflowId: string;
  runId: string;
  nodeId: string;
  decision: "approve" | "reject";
  decidedBy: string;
  decidedByAuthority?: WorkflowDeciderAuthority;
  reason?: string;
  /** Required when approving a node that offers options; must be one of them. */
  choice?: string;
  expectedRevision: number;
}
export interface RetryWorkflowNodeInput {
  workflowId: string;
  runId: string;
  nodeId: string;
  idempotencyKey: string;
}
export interface WorkflowCallInput {
  workflowId: string;
  caller: { workflowId: string; runId: string; nodeId: string };
  input: Record<string, JsonValue>;
  idempotencyKey: string;
  itemIndex?: number;
  todoId?: string;
}
