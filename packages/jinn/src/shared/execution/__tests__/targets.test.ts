import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JINN_HOME } from "../../paths.js";
import { removeExecutionStage } from "../workspace-stage.js";
import { prepareExecution } from "../index.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  removeExecutionStage("targets-docker");
  removeExecutionStage("targets-ssh");
});

function project(): string {
  let base = os.tmpdir();
  while (JINN_HOME === base || base.startsWith(`${JINN_HOME}${path.sep}`)) base = path.dirname(base);
  const root = fs.mkdtempSync(path.join(base, "jinn-target-"));
  cleanups.push(root);
  return root;
}

const resolvedMcp = {
  mcpServers: {
    jinn: {
      command: "node",
      args: ["/local/jinn/server-entry.js"],
      env: { JINN_GATEWAY_URL: "http://127.0.0.1:4317" },
    },
    remote: { url: "https://example.test/mcp" },
  },
};

describe("execution target MCP mapping", () => {
  it("rewrites the built-in server for Docker and leaves URL servers alone", async () => {
    const root = project();
    const lease = await prepareExecution({
      target: "docker",
      docker: { image: "image", jinnMcp: { node: "/usr/bin/node", entry: "/opt/jinn/server-entry.js" } },
      workspace: { root, staging: "in-place" },
    }, {
      engineName: "claude",
      sessionId: "targets-docker",
      resolvedMcp,
    });

    expect(lease.resolvedMcp?.mcpServers.jinn).toMatchObject({
      command: "/usr/bin/node",
      args: ["/opt/jinn/server-entry.js"],
      env: { JINN_HOME: JINN_HOME, JINN_GATEWAY_URL: "http://127.0.0.1:4317" },
    });
    expect(lease.resolvedMcp?.mcpServers.remote).toEqual({ url: "https://example.test/mcp" });
    expect(lease.mcpConfigPath).toMatch(/config\.docker\.json$/);
    expect(fs.existsSync(lease.mcpConfigPath!)).toBe(true);
  });

  it("returns remote paths for SSH argv, MCP, and attachments", async () => {
    const root = project();
    const attachment = path.join(JINN_HOME, "uploads", "targets-report.pdf");
    fs.mkdirSync(path.dirname(attachment), { recursive: true });
    fs.writeFileSync(attachment, "report");
    const lease = await prepareExecution({
      target: "ssh",
      workspace: { root, staging: "copy" },
      ssh: {
        host: "build.example.com",
        user: "jinn",
        homeRoot: "/home/jinn",
        workspaceRoot: "/home/jinn/workspace",
        jinnMcp: { node: "/usr/bin/node", entry: "/opt/jinn/server-entry.js" },
      },
    }, {
      engineName: "claude",
      sessionId: "targets-ssh",
      resolvedMcp,
      attachments: [attachment],
    });

    expect(lease.mcpConfigPath).toMatch(/^\/home\/jinn\/\.jinn\/tmp\/mcp\/config\.ssh\.json$/);
    expect(lease.resolvedMcp?.mcpServers.jinn).toMatchObject({ env: { JINN_HOME: "/home/jinn/.jinn" } });
    expect(lease.attachments?.[0]).toMatch(/^\/home\/jinn\/\.jinn\/tmp\/execution\/attachments\/[0-9a-f]{12}-targets-report\.pdf$/);
  });
});
