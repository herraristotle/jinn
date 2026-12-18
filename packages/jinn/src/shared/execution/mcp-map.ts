/**
 * MCP payload rewriting for the docker and ssh targets: path-valued argv/env
 * remapping, the built-in Jinn server's target-local interpreter, and the
 * per-target config file written beside the session's MCP files.
 */
import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../paths.js";
import { sanitize } from "./bubblewrap.js";
import { rewriteDockerLoopbackUrl } from "./docker.js";
import type { ExecutionRequest, JinnMcpRuntime } from "./types.js";
import type { McpServerConfig, ResolvedMcpConfig } from "../types.js";

export interface McpTargetOptions {
  target: "docker" | "ssh";
  jinnHome: string;
  runtime?: JinnMcpRuntime;
  mapPath: (value: string) => string;
  gatewayUrl?: string;
  /** Docker Desktop exposes the host as a non-loopback name. */
  loopbackHost?: string;
}

/**
 * Rewrite the MCP payload for a target that is not the host. The built-in Jinn
 * server always needs a target-local interpreter and entry; other stdio
 * servers map path-valued argv/env. URL servers keep their URL because the
 * gateway/proxy ports are reverse-tunnelled or host-networked.
 */
export function mapMcpForTarget(request: ExecutionRequest, options: McpTargetOptions): ResolvedMcpConfig | undefined {
  const payload = request.resolvedMcp
    ?? (request.mcpConfigPath
      ? JSON.parse(fs.readFileSync(request.mcpConfigPath, "utf8")) as ResolvedMcpConfig
      : undefined);
  if (!payload) return undefined;
  return {
    mcpServers: Object.fromEntries(
      Object.entries(payload.mcpServers).map(([name, server]) => [name, mapMcpServer(name, server, options)]),
    ),
  };
}

function mapMcpServer(name: string, server: McpServerConfig, options: McpTargetOptions): McpServerConfig {
  if (name === "jinn") return mapJinnServer(server, options);
  if ("url" in server && options.loopbackHost) {
    return { ...server, url: rewriteDockerLoopbackUrl(server.url, options.loopbackHost) };
  }
  if (!("command" in server)) return server;
  return {
    ...server,
    command: options.mapPath(server.command),
    args: (server.args ?? []).map((arg) => options.mapPath(arg)),
    ...(server.env
      ? { env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, options.mapPath(value)])) }
      : {}),
  };
}

function mapJinnServer(server: McpServerConfig, options: McpTargetOptions): McpServerConfig {
  if (!options.runtime?.entry) {
    throw new Error(
      `The built-in Jinn MCP server needs execution.${options.target}.jinnMcp.entry `
      + `(an absolute path to server-entry.js in the ${options.target} target).`,
    );
  }
  const stdio = server as Extract<McpServerConfig, { command: string }>;
  return {
    ...stdio,
    command: options.runtime.node ?? "node",
    args: [options.runtime.entry],
    env: {
      ...(stdio.env ?? {}),
      JINN_HOME: options.jinnHome,
      ...(options.gatewayUrl ? { JINN_GATEWAY_URL: options.gatewayUrl } : {}),
    },
  };
}

/** Write the target-specific Claude config beside the session's MCP files. */
export function writeTargetMcpConfig(sessionId: string, payload: ResolvedMcpConfig, target: string): string {
  const safe = sanitize(sessionId);
  const dir = path.join(JINN_HOME, "tmp", "mcp", safe);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `config.${target}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  return file;
}
