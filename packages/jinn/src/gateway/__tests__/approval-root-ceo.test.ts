import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CALLER_SESSION_CAPABILITY_HEADER,
  CALLER_SESSION_HEADER,
  ensureSessionCapability,
} from "../../mcp/identity.js";

/**
 * GRS-021c - a designated CEO (`role: ceo` with no manager) is the org root.
 * The root replaces the virtual COO as the default approval target for work
 * that has no manager. Its own work is targeted at the root, but the owner
 * check refuses self-decision, so only the operator can decide it. Root is not
 * a blanket authority grant: it decides as the routed target, not merely by
 * being at the top of the graph.
 */
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-root-ceo-"));
process.env.JINN_HOME = tmpHome;
const portalName = "Portal COO";

fs.writeFileSync(
  path.join(tmpHome, "config.yaml"),
  `gateway: {}
engines:
  default: codex
  codex: { model: gpt-5.5 }
  claude: {}
portal:
  portalName: "${portalName}"
  setupComplete: true
`,
);

const orgDir = path.join(tmpHome, "org", "exec");
fs.mkdirSync(orgDir, { recursive: true });
const write = (name: string, body: string) =>
  fs.writeFileSync(path.join(orgDir, `${name}.yaml`), `name: ${name}\n${body}`);
write("ceo", "displayName: CEO\ntitle: Chief Executive\nrole: ceo\ndepartment: exec\nengine: codex\nmodel: gpt-5.5\npersona: Runs the company.\n");
write("platform-lead", "displayName: Platform Lead\ndepartment: exec\nreportsTo: ceo\nengine: codex\nmodel: gpt-5.5\npersona: Leads platform.\n");
write("platform-manager", "displayName: Platform Manager\ndepartment: exec\nreportsTo: platform-lead\nengine: codex\nmodel: gpt-5.5\npersona: Manages platform.\n");
write("platform-worker", "displayName: Platform Worker\ndepartment: exec\nreportsTo: platform-manager\nengine: codex\nmodel: gpt-5.5\npersona: Executes platform work.\n");

type Store = typeof import("../../work-items/store.js");
type Approvals = typeof import("../../work-items/approvals.js");
type Registry = typeof import("../../sessions/registry.js");
type Authority = typeof import("../approval-authority.js");
type Hierarchy = typeof import("../org-hierarchy.js");

let store: Store;
let approvals: Approvals;
let registry: Registry;
let authority: Authority;
let hierarchy: Hierarchy;

function sessionHeaders(sessionId: string): Record<string, string> {
  return {
    [CALLER_SESSION_HEADER]: sessionId,
    [CALLER_SESSION_CAPABILITY_HEADER]: ensureSessionCapability(sessionId),
  };
}

function pendingFor(assignee: string | undefined, title: string) {
  const item = store.createWorkItem({ title, source: "human", status: "backlog", assignee });
  return approvals.requestApproval(item.id, { request: `Approve ${title}`, actor: "test" });
}

beforeAll(async () => {
  store = await import("../../work-items/store.js");
  approvals = await import("../../work-items/approvals.js");
  registry = await import("../../sessions/registry.js");
  authority = await import("../approval-authority.js");
  hierarchy = await import("../org-hierarchy.js");
  (await import("../../shared/db.js")).initDb();
});

afterAll(async () => {
  (await import("../../shared/db.js")).__closeDbForTest();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("designated root CEO", () => {
  it("resolves the CEO as the hierarchy root and default approval target", async () => {
    const h = hierarchy.resolveOrgHierarchy((await import("../org-registry.js")).orgRegistry());
    expect(h.root).toBe("ceo");
    expect(authority.resolveRootApprovalTarget()).toEqual({
      name: "ceo",
      department: "exec",
      kind: "employee",
    });
  });

  it("routes an unowned approval and a top-level employee's approval to the CEO", () => {
    expect(pendingFor(undefined, "unowned").approvalTarget).toBe("ceo");

    const lead = pendingFor("platform-lead", "lead approval");
    expect(lead.approvalTarget).toBe("ceo");
    expect(lead.approvalTargetKind).toBe("employee");
  });

  it("targets the CEO's own work at the root but refuses self-decision", () => {
    const own = pendingFor("ceo", "ceo work");
    expect(own.approvalTarget).toBe("ceo");
    expect(own.approvalTargetKind).toBe("employee");
  });

  it("lets the routed CEO decide, refuses the owner and peers, and keeps the operator root shortcut", () => {
    const item = pendingFor(undefined, "unowned approval");
    const ceo = registry.createSession({ engine: "codex", source: "web", sourceRef: "ceo", title: "ceo", employee: "ceo" });
    const worker = registry.createSession({ engine: "codex", source: "web", sourceRef: "worker", title: "worker", employee: "platform-worker" });

    expect(authority.resolveApprovalDecisionAuthority(sessionHeaders(ceo.id), item)).toMatchObject({
      ok: true,
      authority: { kind: "employee", employee: "ceo", target: "ceo" },
    });
    expect(authority.resolveApprovalDecisionAuthority(sessionHeaders(worker.id), item)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      authority.resolveApprovalDecisionAuthority({}, item, {
        operatorAuthenticated: true,
        operatorCanActOnRootTarget: true,
      }),
    ).toMatchObject({ ok: true, authority: { kind: "operator" } });
  });

  it("keeps the operator path for the CEO's own work", () => {
    const own = pendingFor("ceo", "ceo operator");
    const ceo = registry.createSession({ engine: "codex", source: "web", sourceRef: "ceo-own", title: "ceo", employee: "ceo" });
    expect(authority.resolveApprovalDecisionAuthority(sessionHeaders(ceo.id), own)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      authority.resolveApprovalDecisionAuthority({}, own, {
        operatorAuthenticated: true,
        operatorCanActOnRootTarget: true,
      }),
    ).toMatchObject({ ok: true, authority: { kind: "operator" } });
  });
});
