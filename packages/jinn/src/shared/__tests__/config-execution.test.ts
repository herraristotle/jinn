import { describe, it, expect } from "vitest";
import { validateConfigShape } from "../config.js";

describe("execution configuration", () => {
  const base = { engines: { claude: { bin: "claude", model: "opus" } } };

  it("accepts every target shape and rejects an empty allowlist", () => {
    expect(validateConfigShape({ ...base, execution: { target: "bubblewrap", network: { mode: "deny" } } })).toEqual([]);
    expect(validateConfigShape({ ...base, execution: { target: "docker", docker: { image: "image" } } })).toEqual([]);
    expect(validateConfigShape({ ...base, execution: { target: "ssh", workspace: { staging: "copy" }, ssh: { host: "h", workspaceRoot: "/srv/w", homeRoot: "/home/jinn" } } })).toEqual([]);
    expect(validateConfigShape({ ...base, execution: { network: { mode: "allowlist", allow: [] } } })[0])
      .toContain("requires execution.network.allow");
  });

  it("refuses the removed sandbox block instead of silently running local", () => {
    expect(validateConfigShape({ ...base, sandbox: { mode: "bubblewrap" } }))
      .toContain("sandbox is no longer supported; replace it with an execution block (see docs/execution-sandbox.md)");
  });

  it("validates the remote MCP runtime paths per target", () => {
    expect(validateConfigShape({ ...base, execution: { target: "docker", docker: {
      image: "image",
      jinnMcp: { node: "node", entry: "/opt/jinn/server-entry.js" },
    } } })).toEqual([]);
    expect(validateConfigShape({ ...base, execution: { target: "ssh", workspace: { staging: "copy" }, ssh: {
      host: "h", workspaceRoot: "/srv/w", homeRoot: "/home/jinn",
      jinnMcp: { node: "node", entry: "/opt/jinn/server-entry.js" },
    } } })).toEqual([]);
    expect(validateConfigShape({ ...base, execution: { target: "docker", docker: {
      image: "image",
      jinnMcp: { entry: "server-entry.js" },
    } } }).some((p) => p.includes("jinnMcp.entry"))).toBe(true);
  });

  it("requires the target-specific required fields", () => {
    expect(validateConfigShape({ ...base, execution: { target: "docker" } }).some((p) => p.includes("docker.image"))).toBe(true);
    expect(validateConfigShape({ ...base, execution: { target: "ssh" } }).some((p) => p.includes("ssh.host"))).toBe(true);
  });
});
