// packages/jinn/src/mcp/__tests__/engine-wiring.test.ts
/**
 * GRS-018 item 5 — the per-engine wiring seam for the GRS-017 default-on
 * decision (designed in parallel; NOT flipped here).
 *
 * One REAL resolver payload (mcp.gateway.enabled === true) is driven through
 * every MCP-capable engine's attach translation, pinning per engine:
 *   1. the jinn server reaches the engine's per-session attach artifact, and
 *   2. the engine's secret-channel contract holds:
 *        claude — temp-file JSON carries the spec verbatim (URL env only);
 *        codex  — argv `-c` overrides, allowlisted env only, NEVER the token;
 *        grok   — marker-guarded project TOML, allowlisted env only, NEVER
 *                 the token;
 *        hermes — in-memory ACP array; the ONLY channel that carries the
 *                 token (hermes filters inherited env for MCP subprocesses,
 *                 and the ACP stdin pipe never touches disk/argv).
 * And the OFF position: without the opt-in, every adapter produces a no-op —
 * so when GRS-017 flips the default, the only intended change is the
 * resolver's gate, and any adapter-level surprise fails one of these tests.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveMcpServers, writeMcpConfigFile, cleanupMcpConfigFile, MCP_CAPABLE_ENGINES } from "../resolver.js";
import { codexMcpConfigArgs } from "../../engines/codex.js";
import { prepareGrokProjectMcpConfig, cleanupGrokProjectMcpConfig, JINN_GROK_MCP_MARKER } from "../../engines/grok-mcp.js";
import { buildAcpMcpServers } from "../../engines/hermes-mcp.js";
import { expectPosixMode } from "../../shared/test-support/posix-mode.js";
import { GATEWAY_URL, TOKEN, ON, OFF, armWiringEnv, restoreWiringEnv } from "./engine-wiring-env.js";

beforeEach(armWiringEnv);
afterEach(restoreWiringEnv);

describe("per-engine jinn-server wiring (GRS-018 seam for GRS-017 default-on)", () => {
  it("covers every MCP-capable engine (fails when the set grows without a wiring test here)", () => {
    // If a new engine joins MCP_CAPABLE_ENGINES, add its attach-artifact case
    // below and extend this list — the seam must stay complete.
    expect([...MCP_CAPABLE_ENGINES].sort()).toEqual(["antigravity", "claude", "codex", "grok", "hermes", "omp", "opencode", "pi"]);
  });

  it("claude: temp-file JSON carries the jinn spec verbatim, non-secret env only, and cleans up", () => {
    const resolved = resolveMcpServers(ON, undefined);
    const p = writeMcpConfigFile(resolved, "wiring-claude");
    try {
      expectPosixMode(fs.statSync(p), 0o600);
      const onDisk = JSON.parse(fs.readFileSync(p, "utf-8"));
      expect(onDisk.mcpServers.jinn.command).toBeTruthy();
      // GRS-018 unified builtin env: URL + JINN_HOME (token-fallback hint) —
      // both non-secret; the bearer itself must never appear in the file.
      expect(onDisk.mcpServers.jinn.env.JINN_GATEWAY_URL).toBe(GATEWAY_URL);
      expect(typeof onDisk.mcpServers.jinn.env.JINN_HOME).toBe("string");
      expect(fs.readFileSync(p, "utf-8")).not.toContain(TOKEN);
    } finally {
      cleanupMcpConfigFile("wiring-claude");
    }
    expect(fs.existsSync(p)).toBe(false);
  });

  it("codex: -c argv overrides carry the jinn server with allowlisted env, NEVER the token", () => {
    const resolved = resolveMcpServers(ON, undefined);
    const args = codexMcpConfigArgs(resolved);
    const joined = args.join(" ");
    expect(joined).toContain("mcp_servers.jinn.command=");
    expect(joined).toContain(`JINN_GATEWAY_URL=${JSON.stringify(GATEWAY_URL)}`);
    expect(joined).not.toContain(TOKEN);
  });

  it("grok: marker-guarded project TOML carries the jinn server with allowlisted env, NEVER the token", () => {
    const resolved = resolveMcpServers(ON, undefined);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wiring-grok-"));
    try {
      const handle = prepareGrokProjectMcpConfig(cwd, resolved);
      expect(handle.attached).toBe(true);
      if (handle.attached) {
        const toml = fs.readFileSync(handle.configPath, "utf-8");
        expect(toml.startsWith(JINN_GROK_MCP_MARKER)).toBe(true);
        expect(toml).toContain("[mcp_servers.jinn]");
        expect(toml).toContain(`JINN_GATEWAY_URL = ${JSON.stringify(GATEWAY_URL)}`);
        expect(toml).not.toContain(TOKEN);
        cleanupGrokProjectMcpConfig(handle);
        expect(fs.existsSync(handle.configPath)).toBe(false);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("hermes: ACP wire array carries the jinn server WITH the token (the one in-memory channel)", () => {
    const resolved = resolveMcpServers(ON, undefined);
    const wire = buildAcpMcpServers(resolved);
    const jinn = wire.find((s) => s.name === "jinn");
    expect(jinn).toBeDefined();
    expect(jinn!.env).toContainEqual({ name: "JINN_GATEWAY_URL", value: GATEWAY_URL });
    expect(jinn!.env).toContainEqual({ name: "JINN_GATEWAY_TOKEN", value: TOKEN });
  });

  it("explicit kill switch keeps every adapter a no-op for jinn", () => {
    const resolved = resolveMcpServers({ ...OFF, gateway: { enabled: false } }, undefined);
    expect(resolved.mcpServers.jinn).toBeUndefined();

    // codex: no jinn override in argv.
    expect(codexMcpConfigArgs(resolved).join(" ")).not.toContain("mcp_servers.jinn");

    // grok: attach declines outright.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wiring-grok-off-"));
    try {
      expect(prepareGrokProjectMcpConfig(cwd, resolved)).toEqual({ attached: false });
      expect(fs.existsSync(path.join(cwd, ".grok"))).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }

    // hermes: no jinn entry on the ACP wire (and thus no token anywhere).
    expect(buildAcpMcpServers(resolved).find((s) => s.name === "jinn")).toBeUndefined();

    // claude: the temp file simply carries no jinn server.
    const p = writeMcpConfigFile(resolved, "wiring-claude-off");
    try {
      expect(JSON.parse(fs.readFileSync(p, "utf-8")).mcpServers.jinn).toBeUndefined();
    } finally {
      cleanupMcpConfigFile("wiring-claude-off");
    }
  });
});
