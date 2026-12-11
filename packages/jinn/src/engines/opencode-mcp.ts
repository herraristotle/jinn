import fs from "node:fs";
import path from "node:path";
import type { ResolvedMcpConfig } from "../shared/types.js";
import { JINN_HOME } from "../shared/paths.js";
import { logger } from "../shared/logger.js";

export type OpenCodeConfigHandle =
  | { attached: false }
  | { attached: true; configPath: string; configDir: string; released?: boolean };

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/**
 * OpenCode v2 reads extra configuration from `OPENCODE_CONFIG` and layers it over
 * the operator's global config, so only the peer MCP servers need a per-session
 * file. V2 groups servers under `mcp.servers` and disables a configured server
 * with `disabled`, not `enabled`.
 *
 * The file carries the resolved Jinn capability env, so it lives under JINN_HOME
 * with 0600 and is removed as soon as the turn settles.
 */
export function writeOpenCodeMcpConfig(
  resolvedMcp: ResolvedMcpConfig | undefined,
  sessionId: string,
): OpenCodeConfigHandle {
  const servers = resolvedMcp?.mcpServers;
  if (!servers || Object.keys(servers).length === 0) return { attached: false };

  const configDir = path.join(JINN_HOME, "tmp", "opencode-config", safeSessionId(sessionId));
  const configPath = path.join(configDir, "opencode.json");
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const projected: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers)) {
    if (spec && typeof spec === "object" && "url" in spec && typeof spec.url === "string") {
      projected[name] = {
        type: "remote",
        url: spec.url,
        ...(spec.headers ? { headers: spec.headers } : {}),
      };
    } else if (spec && typeof spec === "object" && "command" in spec && typeof spec.command === "string") {
      projected[name] = {
        type: "local",
        command: [spec.command, ...(spec.args ?? [])],
        ...(spec.env ? { environment: spec.env } : {}),
      };
    } else {
      logger.warn(`OpenCode engine cannot translate MCP server "${name}"; skipping it for this session`);
    }
  }

  fs.writeFileSync(configPath, `${JSON.stringify({ mcp: { servers: projected } }, null, 2)}\n`, { mode: 0o600 });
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
