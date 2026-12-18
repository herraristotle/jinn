import fs from "node:fs";
import path from "node:path";
import type { EngineSkillMount, ResolvedMcpConfig } from "../shared/types.js";
import { JINN_HOME } from "../shared/paths.js";
import { logger } from "../shared/logger.js";
import { hiddenSkillNames } from "../shared/skill-commands.js";

export type OpenCodeConfigHandle =
  | { attached: false }
  | { attached: true; configPath: string; configDir: string; released?: boolean };

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** Translate one resolved MCP server into OpenCode v2's shape, or undefined
 *  when the spec is a transport this adapter cannot express. */
function projectMcpServer(spec: NonNullable<ResolvedMcpConfig["mcpServers"]>[string]): Record<string, unknown> | undefined {
  if (!spec || typeof spec !== "object") return undefined;
  if ("url" in spec && typeof spec.url === "string") {
    return {
      type: "remote",
      url: spec.url,
      ...(spec.headers ? { headers: spec.headers } : {}),
    };
  }
  if ("command" in spec && typeof spec.command === "string") {
    return {
      type: "local",
      command: [spec.command, ...(spec.args ?? [])],
      ...(spec.env ? { environment: spec.env } : {}),
    };
  }
  return undefined;
}

/** Translate the resolved MCP set into OpenCode v2's server shape. Unknown
 *  specs are skipped with a log line rather than failing the turn. */
function projectMcpServers(servers: ResolvedMcpConfig["mcpServers"] | undefined): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers ?? {})) {
    const server = projectMcpServer(spec);
    if (server) projected[name] = server;
    else logger.warn(`OpenCode engine cannot translate MCP server "${name}"; skipping it for this session`);
  }
  return projected;
}

/**
 * OpenCode v2 reads extra configuration from `OPENCODE_CONFIG` and layers it over
 * the operator's global config, so the peer MCP servers and skill permissions
 * live in a per-session file. V2 groups servers under `mcp.servers` and disables
 * a configured server with `disabled`, not `enabled`.
 *
 * The file carries the resolved Jinn capability env, so it lives under JINN_HOME
 * with 0600 and is removed as soon as the turn settles.
 *
 * The same document carries skill permissions when an employee narrowed its
 * list. OpenCode runs permission rules in order and the last match wins, so the
 * generated `OPENCODE_CONFIG` (layered over the operator's global config) ends
 * with a deny for each unselected Jinn skill.
 */
export function writeOpenCodeConfig(
  resolvedMcp: ResolvedMcpConfig | undefined,
  sessionId: string,
  skillMount?: EngineSkillMount,
): OpenCodeConfigHandle {
  const projected = projectMcpServers(resolvedMcp?.mcpServers);
  const permissions = hiddenSkillNames(skillMount).map((name) => ({
    action: "skill",
    resource: name,
    effect: "deny",
  }));
  const hasServers = Object.keys(projected).length > 0;
  if (!hasServers && permissions.length === 0) return { attached: false };

  const configDir = path.join(JINN_HOME, "tmp", "opencode-config", safeSessionId(sessionId));
  const configPath = path.join(configDir, "opencode.json");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const config: Record<string, unknown> = {};
  if (hasServers) config.mcp = { servers: projected };
  if (permissions.length > 0) config.permissions = permissions;
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    /* best effort on platforms without chmod */
  }
  return { attached: true, configPath, configDir };
}

export function cleanupOpenCodeConfig(handle: OpenCodeConfigHandle | undefined): void {
  if (!handle || !handle.attached || handle.released) return;
  handle.released = true;
  try {
    fs.rmSync(handle.configDir, { recursive: true, force: true });
  } catch {
    /* best effort temp cleanup */
  }
}
