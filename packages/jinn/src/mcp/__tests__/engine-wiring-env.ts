import { setJinnAttachGate } from "../attachment.js";
import type { McpGlobalConfig } from "../../shared/types.js";

/**
 * The shared environment for the engine-wiring suites: the gateway URL and
 * token every attach artifact must (or must not) carry, the ON/OFF resolver
 * payloads, and the attach-gate arming those suites need. It lives beside the
 * two wiring test files so the ON/OFF shapes and the gate rule — the resolver
 * fails closed unless the smoke gate is armed-ok — have exactly one home.
 */

export const GATEWAY_URL = "http://127.0.0.1:56789";
export const TOKEN = "wiring-test-secret-token";
export const ON: McpGlobalConfig = { browser: { enabled: false }, gateway: { enabled: true } } as McpGlobalConfig;
export const OFF: McpGlobalConfig = { browser: { enabled: false } } as McpGlobalConfig;

let envBackup: Record<string, string | undefined>;

/** Pin the wiring env and arm the attach gate for the tests that follow. */
export function armWiringEnv(): void {
  envBackup = { JINN_GATEWAY_URL: process.env.JINN_GATEWAY_URL, JINN_GATEWAY_TOKEN: process.env.JINN_GATEWAY_TOKEN };
  process.env.JINN_GATEWAY_URL = GATEWAY_URL;
  process.env.JINN_GATEWAY_TOKEN = TOKEN;
  // GRS-017e-fix: the resolver only attaches jinn behind an armed-ok smoke
  // gate (unarmed fails closed); a booted gateway arms it, so wiring tests do.
  setJinnAttachGate({ ok: true });
}

/** Undo {@link armWiringEnv}: disarm the gate and restore the saved env. */
export function restoreWiringEnv(): void {
  setJinnAttachGate(null);
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
