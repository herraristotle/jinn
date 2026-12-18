import { describe, it, expect } from "vitest";
import { resolveOrgHierarchy, isOrgAncestor } from "../org-hierarchy.js";
import type { Employee } from "../../shared/types.js";

function emp(name: string, opts: Partial<Employee> = {}): Employee {
  return {
    name,
    system: opts.system,
    displayName: opts.displayName ?? name,
    title: opts.title,
    role: opts.role ?? "general",
    department: opts.department ?? "default",
    engine: opts.engine ?? "claude",
    model: opts.model ?? "opus",
    persona: opts.persona ?? `persona for ${name}`,
    reportsTo: opts.reportsTo,
  };
}

function registry(...employees: Employee[]): Map<string, Employee> {
  const map = new Map<string, Employee>();
  for (const e of employees) map.set(e.name, e);
  return map;
}

describe("resolveOrgHierarchy", () => {
  it("handles empty registry", () => {
    const h = resolveOrgHierarchy(new Map());
    expect(h.root).toBeNull();
    expect(h.sorted).toEqual([]);
    expect(h.warnings).toEqual([]);
    expect(Object.keys(h.nodes)).toHaveLength(0);
  });

  it("a CEO with no reportsTo is the root", () => {
    const h = resolveOrgHierarchy(registry(emp("alice", { role: "ceo" })));
    expect(h.root).toBe("alice");
    expect(h.nodes["alice"].parentName).toBeNull();
    expect(h.nodes["alice"].depth).toBe(0);
    expect(h.sorted).toEqual(["alice"]);
  });

  it("a single employee without role ceo is top-level, not the root", () => {
    const h = resolveOrgHierarchy(registry(emp("alice")));
    expect(h.root).toBeNull();
    expect(h.nodes["alice"].parentName).toBeNull();
  });

  it("the root CEO anchors a reportsTo tree", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec", role: "ceo" }),
        emp("alice", { department: "eng", reportsTo: "coo" }),
      ),
    );
    expect(h.root).toBe("coo");
    expect(h.nodes["coo"].parentName).toBeNull();
    expect(h.nodes["coo"].depth).toBe(0);
    expect(h.nodes["alice"].parentName).toBe("coo");
    expect(h.nodes["alice"].depth).toBe(1);
  });

  it("system employees do not hide the real org's root CEO", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("todo-shaper", { department: "system", system: true, role: "system" }),
        emp("coo", { department: "exec", role: "ceo" }),
        emp("eng", { department: "eng", reportsTo: "coo" }),
      ),
    );
    expect(h.root).toBe("coo");
    expect(h.nodes["todo-shaper"].parentName).toBeNull();
  });

  it("multiple top-level employees without a CEO leave no root", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec" }),
        emp("someone", { department: "exec" }),
      ),
    );
    expect(h.root).toBeNull();
    expect(h.nodes["coo"].parentName).toBeNull();
    expect(h.nodes["someone"].parentName).toBeNull();
  });

  it("multiple root CEOs warn and pick the first by name", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("zoe", { department: "exec", role: "ceo" }),
        emp("alice", { department: "exec", role: "ceo" }),
      ),
    );
    expect(h.root).toBe("alice");
    expect(h.warnings.filter((w) => w.type === "multiple_ceo_roots")).toHaveLength(1);
  });

  it("a CEO with a manager is not the root and warns", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("alice", { department: "exec", role: "ceo", reportsTo: "chair" }),
        emp("chair", { department: "exec" }),
      ),
    );
    expect(h.root).toBeNull();
    expect(h.warnings).toEqual([
      expect.objectContaining({ employee: "alice", type: "ceo_not_root", ref: "chair" }),
    ]);
  });

  it("linear chain → correct depths and directReports", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec" }),
        emp("mgr", { department: "eng", reportsTo: "coo" }),
        emp("dev", { department: "eng", reportsTo: "mgr" }),
      ),
    );
    expect(h.nodes["coo"].depth).toBe(0);
    expect(h.nodes["mgr"].depth).toBe(1);
    expect(h.nodes["dev"].depth).toBe(2);
    expect(h.nodes["coo"].directReports).toContain("mgr");
    expect(h.nodes["mgr"].directReports).toContain("dev");
    expect(h.nodes["dev"].directReports).toEqual([]);
  });

  it("chain is computed correctly", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec" }),
        emp("mgr", { department: "eng", reportsTo: "coo" }),
        emp("dev", { department: "eng", reportsTo: "mgr" }),
      ),
    );
    expect(h.nodes["coo"].chain).toEqual(["coo"]);
    expect(h.nodes["mgr"].chain).toEqual(["coo", "mgr"]);
    expect(h.nodes["dev"].chain).toEqual(["coo", "mgr", "dev"]);
  });

  it("cycle → cycle broken, warning emitted", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("a", { department: "d", reportsTo: "c" }),
        emp("b", { department: "d", reportsTo: "a" }),
        emp("c", { department: "d", reportsTo: "b" }),
      ),
    );
    const cycleWarnings = h.warnings.filter((w) => w.type === "cycle");
    expect(cycleWarnings.length).toBeGreaterThanOrEqual(1);
    expect(h.sorted.length).toBe(3);
  });

  it("broken ref → warning emitted, the employee becomes a root", () => {
    const h = resolveOrgHierarchy(
      registry(emp("alice", { department: "eng", reportsTo: "nonexistent" })),
    );
    const brokenWarnings = h.warnings.filter((w) => w.type === "broken_ref");
    expect(brokenWarnings).toHaveLength(1);
    expect(brokenWarnings[0].employee).toBe("alice");
    expect(brokenWarnings[0].ref).toBe("nonexistent");
    expect(h.nodes["alice"].parentName).toBeNull();
  });

  it("self ref → warning emitted, the employee becomes a root", () => {
    const h = resolveOrgHierarchy(
      registry(emp("alice", { department: "eng", reportsTo: "alice" })),
    );
    const selfWarnings = h.warnings.filter((w) => w.type === "self_ref");
    expect(selfWarnings).toHaveLength(1);
    expect(h.nodes["alice"].parentName).toBeNull();
  });

  it("cross-department reporting → warning emitted, relationship preserved", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("mgr", { department: "eng" }),
        emp("writer", { department: "marketing", reportsTo: "mgr" }),
      ),
    );
    const crossWarnings = h.warnings.filter((w) => w.type === "cross_department");
    expect(crossWarnings).toHaveLength(1);
    expect(h.nodes["writer"].parentName).toBe("mgr");
  });

  it("multiple unconnected employees leave no single display root", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("alpha", { department: "exec" }),
        emp("beta", { department: "exec" }),
      ),
    );
    expect(h.root).toBeNull();
    expect(h.warnings).toEqual([]);
  });

  it("a reportsTo tree resolves its root CEO", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("alice", { department: "eng", role: "ceo" }),
        emp("bob", { department: "eng", reportsTo: "alice" }),
      ),
    );
    expect(h.root).toBe("alice");
    expect(h.nodes["alice"].parentName).toBeNull();
    expect(h.nodes["bob"].parentName).toBe("alice");
  });

  it("no implicit parenting: unconnected employees stay roots", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("mgr", { department: "eng" }),
        emp("sr", { department: "eng" }),
        emp("dev", { department: "eng" }),
      ),
    );
    expect(h.nodes["mgr"].parentName).toBeNull();
    expect(h.nodes["sr"].parentName).toBeNull();
    expect(h.nodes["dev"].parentName).toBeNull();
    expect(h.nodes["mgr"].directReports).toEqual([]);
  });

  it("mixed explicit edges → only reportsTo builds the tree", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec" }),
        emp("eng-lead", { department: "eng", reportsTo: "coo" }),
        emp("dev-a", { department: "eng" }),
        emp("dev-b", { department: "eng", reportsTo: "eng-lead" }),
        emp("mkt-lead", { department: "mkt" }),
        emp("writer", { department: "mkt", reportsTo: "mkt-lead" }),
      ),
    );
    expect(h.nodes["eng-lead"].parentName).toBe("coo");
    expect(h.nodes["dev-a"].parentName).toBeNull();
    expect(h.nodes["dev-b"].parentName).toBe("eng-lead");
    expect(h.nodes["mkt-lead"].parentName).toBeNull();
    expect(h.nodes["writer"].parentName).toBe("mkt-lead");
  });

  it("sorted order is BFS (root CEO first)", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec", role: "ceo" }),
        emp("mgr", { department: "eng", reportsTo: "coo" }),
        emp("dev", { department: "eng", reportsTo: "mgr" }),
      ),
    );
    expect(h.sorted.indexOf("coo")).toBeLessThan(h.sorted.indexOf("mgr"));
    expect(h.sorted.indexOf("mgr")).toBeLessThan(h.sorted.indexOf("dev"));
  });

  it("directReports are sorted by department then name", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo", { department: "exec" }),
        emp("charlie", { department: "eng", reportsTo: "coo" }),
        emp("alice", { department: "design", reportsTo: "coo" }),
        emp("bob", { department: "design", reportsTo: "coo" }),
      ),
    );
    const reports = h.nodes["coo"].directReports;
    expect(reports).toEqual(["alice", "bob", "charlie"]);
  });
});

describe("isOrgAncestor", () => {
  it("is true for a transitive manager and false otherwise", () => {
    const h = resolveOrgHierarchy(
      registry(
        emp("coo"),
        emp("mgr", { reportsTo: "coo" }),
        emp("dev", { reportsTo: "mgr" }),
        emp("other"),
      ),
    );
    expect(isOrgAncestor(h, "coo", "dev")).toBe(true);
    expect(isOrgAncestor(h, "mgr", "dev")).toBe(true);
    expect(isOrgAncestor(h, "dev", "mgr")).toBe(false);
    expect(isOrgAncestor(h, "other", "dev")).toBe(false);
    expect(isOrgAncestor(h, "dev", "dev")).toBe(false);
  });
});
