import { interpolateWorkflowPrompt, resolveBinding } from "./bindings.js";
import { buildNodeContract } from "./contract.js";
import { continuationPrompt } from "./employee-continuation.js";
import type { ApprovalNode, ConditionNode, EmployeeNode, EndNode, JsonValue, WaitNode, WorkflowNodeOutput } from "./model.js";
import { predicatesHold } from "./predicates.js";
import { bindingContext, resolveString } from "./node-dispatch.js";
import { edgeActivated, incoming, nodeRun, upstreamSessions } from "./run-graph.js";
import type { WorkflowRunDetail } from "./runtime.js";

/**
 * The pure per-node read/write resolution: what a node reads from the runs it
 * depends on (merged inputs, condition ports, approvers) and what it writes
 * when it parks, ends, or composes an employee prompt. Every function here is
 * a function of (run, node) alone — no runner state — which is why they live
 * apart from the state machine in runner.ts.
 */

function composeEmployeePrompt(run: WorkflowRunDetail, node: EmployeeNode, continued: boolean): string {
  const prompt = interpolateWorkflowPrompt(continuationPrompt(node, continued), bindingContext(run));
  return `${prompt}\n\n---\n${buildNodeContract(node, upstreamSessions(run, node.id))}`;
}
function conditionPort(run: WorkflowRunDetail, node: ConditionNode): string {
  const context = bindingContext(run);
  return node.config.cases.find((item) => predicatesHold(item.all, context))?.port
    ?? node.config.defaultPort;
}
function inputFor(run: WorkflowRunDetail, nodeId: string): JsonValue {
  const outputs = incoming(run, nodeId).filter((edge) => edgeActivated(run, edge))
    .map((edge) => nodeRun(run, edge.from.nodeId).output).filter((output): output is WorkflowNodeOutput => output !== undefined);
  return outputs.length === 1 ? outputs[0] as unknown as JsonValue : run.input;
}
function mergeOutput(run: WorkflowRunDetail, nodeId: string): WorkflowNodeOutput {
  const values = incoming(run, nodeId).filter((edge) => edgeActivated(run, edge)).map((edge) => {
    const output = nodeRun(run, edge.from.nodeId).output;
    return [edge.from.nodeId, output ?? { text: "", fields: {} }] as const;
  });
  return { text: "", fields: { byNode: Object.fromEntries(values) as unknown as JsonValue } };
}
function approvalRef(run: WorkflowRunDetail, node: ApprovalNode): string | undefined {
  return node.config.approver ? resolveString(node.config.approver, bindingContext(run), "Workflow approver") : undefined;
}
/** What a Wait node writes when it parks. `resumeAt` is the instant it stops
 *  waiting unprompted: the scheduled resume for `duration` and `until`, and the
 *  timeout ceiling for `todo-comment`, which an operator reply pre-empts. */
function waitPark(run: WorkflowRunDetail, node: WaitNode, now: string):
{ resumeAt: string; resolvedConfig?: Record<string, JsonValue> } {
  if (node.config.mode === "duration") {
    return { resumeAt: new Date(Date.parse(now) + node.config.minutes * 60_000).toISOString() };
  }
  if (node.config.mode === "todo-comment") {
    const { todoId } = run.trigger;
    if (!todoId) {
      throw new Error(`Workflow Wait ${node.id} waits for the operator's comment on this run's Todo, `
        + "but the run is not bound to one. Start it from a Todo — a todo-status Trigger, or a manual "
        + "or Workflow Call start that carries a todoId.");
    }
    const { timeoutMinutes } = node.config;
    return { resumeAt: new Date(Date.parse(now) + timeoutMinutes * 60_000).toISOString(),
      resolvedConfig: { mode: "todo-comment", todoId, timeoutMinutes } };
  }
  const value = resolveBinding(node.config.timestamp, bindingContext(run));
  if (typeof value !== "string" || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error("Workflow Wait timestamp must resolve to a canonical instant.");
  }
  return { resumeAt: value };
}
function endOutput(run: WorkflowRunDetail, node: EndNode): WorkflowNodeOutput {
  let fields: Record<string, JsonValue> = {};
  if (node.config.output) {
    const value = resolveBinding(node.config.output, bindingContext(run));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Workflow End ${node.id} output must resolve to a JSON object.`);
    }
    fields = value as Record<string, JsonValue>;
  }
  return { text: node.config.message ?? "", fields };
}

export { approvalRef, composeEmployeePrompt, conditionPort, endOutput, inputFor, mergeOutput, waitPark };
