import { describe, it, expect } from "vitest";
import { buildContext } from "../context.js";
import type { Employee, JinnConfig, OrgHierarchy } from "../../shared/types.js";

const baseOpts = {
  source: "slack",
  channel: "C123",
  user: "Alex",
};

const minimalEmployee: Employee = {
  name: "content-lead",
  displayName: "Content Lead",
  title: "Managing Editor",
  department: "content",
  engine: "claude",
  model: "opus",
  persona: "You lead the content team.",
};
describe("buildContext — maxChars trimming", () => {
  it("strictly bounds an oversized employee context to configured maxChars", () => {
    const cap = 1200;
    const config = {
      gateway: { host: "127.0.0.1", port: 7777 },
      engines: { default: "claude", claude: { model: "opus" } },
      context: { maxChars: cap },
    } as unknown as JinnConfig;
    const oversizedEmployee: Employee = {
      ...minimalEmployee,
      name: "oversized-employee",
      displayName: "Oversized Employee",
      reportsTo: "safety-manager",
      persona: [
        "You own a high-volume content pipeline.",
        "You coordinate approval workflows across the publishing team.",
        "SAFETY: Never publish externally without manager approval.",
        "DO NOT expose credentials in generated content.",
        "Detailed operating procedure. ".repeat(1000),
      ].join("\n"),
    };
    const manager: Employee = {
      ...minimalEmployee,
      name: "safety-manager",
      displayName: "Safety Manager",
      persona: "You manage safety-sensitive publishing.",
    };
    const hierarchy: OrgHierarchy = {
      root: null,
      sorted: [manager.name, oversizedEmployee.name],
      warnings: [],
      nodes: {
        [manager.name]: {
          employee: manager,
          parentName: null,
          directReports: [oversizedEmployee.name],
          depth: 0,
          chain: [manager.name],
        },
        [oversizedEmployee.name]: {
          employee: oversizedEmployee,
          parentName: manager.name,
          directReports: [],
          depth: 1,
          chain: [manager.name, oversizedEmployee.name],
        },
      },
    };
    const out = buildContext({
      ...baseOpts,
      config,
      employee: oversizedEmployee,
      hierarchy,
      connectors: ["slack"],
      jinnMcpAttached: true,
    });
    expect(out.length).toBeLessThanOrEqual(cap);
    expect(out).toContain("# You are Oversized Employee");
    expect(out).toContain("## Current session");
    expect(out).toContain("## Company Identity");
    expect(out).toContain("## Working roster (scoped orientation; not exhaustive)");
    expect(out).toContain("Safety Manager");
    expect(out).toContain("Use the attached Jinn MCP");
    expect(out).toContain("SAFETY: Never publish externally without manager approval.");
    expect(out).toContain("DO NOT expose credentials in generated content.");
    expect(out).not.toContain("You coordinate approval workflows");
  });

  it("does not trim when output is under the default cap", () => {
    const out = buildContext({ ...baseOpts });
    expect(out.length).toBeLessThan(100_000);
    // Essential sections present and intact.
    expect(out).toContain("# You are Jinn");
    expect(out).toContain("## Current session");
  });
});
