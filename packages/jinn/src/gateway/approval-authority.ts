import type { IncomingHttpHeaders } from "node:http";
import { UNIDENTIFIED_TOOL_CALL_ERROR } from "../mcp/identity.js";
import { verifySessionCapability } from "../mcp/identity.js";
import { getSession, isPortalAgentSession, listSessionsByWorkItem } from "../sessions/registry.js";
import type { Employee, Session } from "../shared/types.js";
import type { WorkItem } from "../work-items/store.js";
import { ceoApprovalRoot, portalApprovalRoot, type ApprovalRootKind } from "./approval-root.js";
import { isOrgAncestor, resolveOrgHierarchy } from "./org-hierarchy.js";
import { orgRegistry } from "./org-registry.js";
import { resolveCallerIdentity } from "./session-comm-guards.js";

export { resolveRootApprovalTarget } from "./approval-root.js";
export type { ApprovalRootKind, RootApprovalTarget } from "./approval-root.js";

export interface ApprovalRouteTarget {
  owner: string | null;
  target: string | null;
  root: string | null;
  rootKind: ApprovalRootKind | null;
  targetDepartment: string | null;
  targetIsVirtualRoot: boolean;
}

export interface ApprovalDecisionAuthority extends ApprovalRouteTarget {
  actor: string;
  kind: "employee" | "operator";
  employee?: string;
}

export type ApprovalAuthorityResult =
  | { ok: true; authority: ApprovalDecisionAuthority }
  | { ok: false; status: 403; error: string };

export interface ApprovalDecisionAuthorityOptions {
  /** Browser/operator console acts as the root/COO only on the Todo approval surface. */
  operatorCanActOnRootTarget?: boolean;
  /** Set only after gateway bearer/cookie verification at the HTTP boundary. */
  operatorAuthenticated?: boolean;
  /** Gate reserved for the human operator: no employee may decide it, not even
   *  the COO, and not via escalation. Resolved by the caller from the workflow
   *  node that parked the gate. */
  operatorOnly?: boolean;
  /** Gate the workflow node handed to the COO's own lane: the portal session
   *  decides it, and every employee — including the employee-less child a
   *  session can spawn — still cannot. */
  cooDecidable?: boolean;
}

function employeeDepartment(registry: Map<string, Employee>, employee: string | null): string | null {
  if (!employee) return null;
  return registry.get(employee)?.department ?? null;
}

/** The session that produced this Todo, read off its provenance.
 *
 *  Exported because quick capture needs the SAME answer this file's authority
 *  walk uses: the Todo a Shaper may dispatch has to be the Todo its capture
 *  reports, and two definitions of "which session made this" would eventually
 *  disagree about exactly that. Note it is `sourceRef`, not `createdBy` —
 *  `createdBy` records the employee, so it cannot tell two captures apart. */
export function sourceSessionId(item: WorkItem): string | null {
  if (!item.sourceRef) return null;
  const sessionMatch = /^session:([^:]+):/.exec(item.sourceRef);
  if (sessionMatch) return sessionMatch[1];
  const delegateMatch = /^delegate:([^:]+):/.exec(item.sourceRef);
  if (delegateMatch) return delegateMatch[1];
  return null;
}

function firstKnownLinkedEmployee(item: WorkItem, registry: Map<string, Employee>): string | null {
  for (const session of listSessionsByWorkItem(item.id)) {
    if (session.employee && registry.has(session.employee)) return session.employee;
  }
  return null;
}

function sourceEmployee(item: WorkItem, registry: Map<string, Employee>): string | null {
  const id = sourceSessionId(item);
  if (!id) return null;
  const session = getSession(id);
  return session?.employee && registry.has(session.employee) ? session.employee : null;
}

export function resolveApprovalRouteTarget(item: WorkItem): ApprovalRouteTarget {
  const registry = orgRegistry();
  const hierarchy = resolveOrgHierarchy(registry);
  const portalRoot = portalApprovalRoot(registry);
  const rootTarget = ceoApprovalRoot(registry) ?? portalRoot;
  const root = rootTarget?.name ?? null;
  const owner =
    item.assignee && registry.has(item.assignee)
      ? item.assignee
      : firstKnownLinkedEmployee(item, registry) ?? sourceEmployee(item, registry);

  if (item.approvalTargetKind === "none") {
    return {
      owner: owner ?? null,
      target: null,
      root,
      rootKind: rootTarget?.kind ?? null,
      targetDepartment: null,
      targetIsVirtualRoot: false,
    };
  }

  if (item.approvalTargetKind === "virtual") {
    const target = item.approvalTarget ?? null;
    return {
      owner: owner ?? null,
      target,
      root: target,
      rootKind: target ? "virtual" : null,
      targetDepartment: null,
      targetIsVirtualRoot: !!target,
    };
  }

  if (item.approvalTargetKind === "employee") {
    const target = item.approvalTarget ?? null;
    return {
      owner: owner ?? null,
      target,
      root,
      rootKind: rootTarget?.kind ?? null,
      targetDepartment: employeeDepartment(registry, target),
      targetIsVirtualRoot: false,
    };
  }

  if (item.approvalTarget) {
    const target = item.approvalTarget;
    const targetIsVirtualRoot = !!portalRoot && target === portalRoot.name;
    return {
      owner: owner ?? null,
      target,
      root,
      rootKind: rootTarget?.kind ?? null,
      targetDepartment: targetIsVirtualRoot ? null : employeeDepartment(registry, target),
      targetIsVirtualRoot,
    };
  }

  // The root is the default target for unowned and top-level work. A root
  // CEO's own work is therefore also targeted at the root; the owner check in
  // resolveApprovalDecisionAuthority refuses self-decision, so only the
  // operator can decide it.
  const derivedTarget = owner ? hierarchy.nodes[owner]?.parentName ?? root : root;
  const explicitTarget =
    item.approvalTarget &&
    (registry.has(item.approvalTarget) ||
      item.approvalTarget === root ||
      item.approvalTarget === portalRoot?.name)
      ? item.approvalTarget
      : null;
  const target = explicitTarget ?? derivedTarget ?? null;
  const targetIsVirtualRoot = !!portalRoot && target === portalRoot.name;
  return {
    owner: owner ?? null,
    target,
    root,
    rootKind: rootTarget?.kind ?? null,
    targetDepartment: targetIsVirtualRoot ? null : employeeDepartment(registry, target),
    targetIsVirtualRoot,
  };
}

function callerSession(headers: IncomingHttpHeaders, operatorAuthenticated = false): { ok: true; session: Session } | { ok: false; error: string } | { ok: true; operator: true } {
  const identity = resolveCallerIdentity(headers, {
    sessionExists: (sessionId) => !!getSession(sessionId),
    verifySessionCapability,
    requireCapability: true,
    operatorAuthenticated,
  });
  if (identity.kind === "unidentified-tool" || identity.kind === "unauthenticated") return { ok: false, error: UNIDENTIFIED_TOOL_CALL_ERROR };
  if (identity.kind === "operator") return { ok: true, operator: true };
  const session = getSession(identity.callerId);
  return session ? { ok: true, session } : { ok: false, error: UNIDENTIFIED_TOOL_CALL_ERROR };
}

export function resolveApprovalDecisionAuthority(
  headers: IncomingHttpHeaders,
  item: WorkItem,
  opts: ApprovalDecisionAuthorityOptions = {},
): ApprovalAuthorityResult {
  const route = resolveApprovalRouteTarget(item);
  const caller = callerSession(headers, opts.operatorAuthenticated);
  if (!caller.ok) return { ok: false, status: 403, error: caller.error };

  if ("operator" in caller) {
    if (opts.operatorOnly) return { ok: true, authority: { ...route, kind: "operator", actor: "operator" } };
    // The operator may decide a gate routed to the virtual COO or to the
    // root CEO. Root routing is the operator's shortcut,
    // not employee authority: the root employee still decides only through
    // the ordinary routed-target or manager rules below.
    const routedToRoot =
      opts.operatorCanActOnRootTarget === true &&
      !!route.target &&
      (route.targetIsVirtualRoot ||
        route.target === route.root ||
        route.target === resolveOrgHierarchy(orgRegistry()).root);
    if (!routedToRoot && !item.approvalEscalatedAt) {
      return {
        ok: false,
        status: 403,
        error: "operator/aCEO approval decisions require a root/COO-routed approval or an explicit escalation from the routed manager or COO first",
      };
    }
    return { ok: true, authority: { ...route, kind: "operator", actor: "operator" } };
  }

  // Ahead of every employee path, including the escalated-executive one: an
  // operator-only gate must not be reachable by escalating it to the COO.
  if (opts.operatorOnly) {
    return { ok: false, status: 403, error: `Todo ${item.id} has an operator-only approval; only the operator/aCEO may decide it` };
  }

  // The COO's own lane, ahead of the employee-identity refusal below: that
  // refusal reads an employee-less session as no identity at all, which is
  // exactly what the portal session is. Keyed on the whole portal shape and not
  // on the missing employee, or the child anyone can spawn would inherit it.
  // Admitted only for the portal — a routed manager falling through to ordinary
  // org rules would decide the Todo while the workflow gate stayed pending.
  if (opts.cooDecidable) {
    if (isPortalAgentSession(caller.session)) {
      return { ok: true, authority: { ...route, kind: "operator", actor: `session:${caller.session.id}` } };
    }
    return { ok: false, status: 403, error: `Todo ${item.id} has a COO-decidable approval; only the COO portal session may decide it` };
  }

  const employee = caller.session.employee;
  if (!employee) {
    return { ok: false, status: 403, error: `session ${caller.session.id} has no employee identity; approval decisions require manager/COO authority` };
  }
  const registry = orgRegistry();
  const emp = registry.get(employee);
  if (!emp) {
    return { ok: false, status: 403, error: `employee "${employee}" is not in the org roster; approval decisions require manager/COO authority` };
  }
  if (route.owner && employee === route.owner) {
    return { ok: false, status: 403, error: `employee "${employee}" owns Todo ${item.id} and cannot decide its own approval` };
  }
  if (route.target && employee === route.target && !route.targetIsVirtualRoot) {
    return { ok: true, authority: { ...route, kind: "employee", employee, actor: employee } };
  }
  const hierarchy = resolveOrgHierarchy(registry);
  // Structural authority: anyone with a direct report outranks their subtree.
  // Title and rank-like labels grant nothing.
  const manager = (hierarchy.nodes[employee]?.directReports.length ?? 0) > 0;
  if (manager && route.owner && isOrgAncestor(hierarchy, employee, route.owner)) {
    return { ok: true, authority: { ...route, kind: "employee", employee, actor: employee } };
  }
  return {
    ok: false,
    status: 403,
    error: `employee "${employee}" is not the routed approval target${route.target ? ` "${route.target}"` : ""} or COO for Todo ${item.id}`,
  };
}
