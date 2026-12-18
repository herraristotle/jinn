import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../shared/paths.js";

/**
 * Read the gateway bearer from the 0600 `<home>/gateway.json` — the SAME file,
 * shape check included, that the builtin server's `resolveServerToken`
 * (mcp/server.ts) falls back to when an engine (codex, probe-verified) gives
 * MCP subprocesses a clean env. Single-sourced here so the smoke probe and the
 * server can never drift apart on what "the child's token" means.
 *
 * Default home = the INSTANCE-AWARE `JINN_HOME` from shared/paths (GRS-017e-fix
 * finding 3): the same resolution the rest of the gateway uses (env JINN_HOME →
 * `~/.${JINN_INSTANCE}` → `~/.jinn`), and the same value `buildJinnServerSpec`
 * hands the child. A hardcoded `~/.jinn` fallback would probe the WRONG
 * instance's credential file on a multi-instance host.
 */
export function readGatewayJsonToken(home?: string): string | undefined {
  try {
    const dir = home || JINN_HOME;
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "gateway.json"), "utf-8")) as { token?: unknown };
    // Same shape check as auth.ts ensureGatewayAuthToken (>= 32 chars).
    if (typeof raw.token === "string" && raw.token.length >= 32) return raw.token;
  } catch {
    /* no file / unreadable / malformed */
  }
  return undefined;
}
