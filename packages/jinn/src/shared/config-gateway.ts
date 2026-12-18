import fs from "node:fs";
import yaml from "js-yaml";
import { CONFIG_PATH } from "./paths.js";
import type { JinnConfig } from "./types.js";

/** The gateway keys JINN_HOST/JINN_PORT may name. */
export interface GatewayBinding {
  host?: string;
  port?: number;
}

// Warn once per bad value: gatewayEnvOverrides() is reached from loadConfig(), which
// polling paths call repeatedly (waitForPortFree every 200ms, reloadConfig on every
// write), so one typo otherwise floods the boot log.
const warnedPortValues = new Set<string>();

/**
 * The binding the environment names. A container has to bind 0.0.0.0 — its own loopback is
 * not the published port — but that is a fact about this process, not a choice the user
 * recorded, and config.yaml outlives it on a volume. saveConfigAtomic keeps it out.
 */
export function gatewayEnvOverrides(env: NodeJS.ProcessEnv = process.env): GatewayBinding {
  const overrides: GatewayBinding = {};

  const host = env.JINN_HOST?.trim();
  if (host) overrides.host = host;

  const rawPort = env.JINN_PORT?.trim();
  if (rawPort) {
    const port = Number(rawPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      overrides.port = port;
    } else if (!warnedPortValues.has(rawPort)) {
      warnedPortValues.add(rawPort);
      console.warn(`Ignoring JINN_PORT=${JSON.stringify(rawPort)}: not a valid port number.`);
    }
  }

  return overrides;
}

/** Resolve the environment's binding onto a loaded config, in place. */
export function applyGatewayEnvOverrides(config: JinnConfig, env: NodeJS.ProcessEnv = process.env): void {
  const overrides = gatewayEnvOverrides(env);
  if (Object.keys(overrides).length === 0) return;
  config.gateway = { ...config.gateway, ...overrides };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function gatewayBindingOf(gateway: unknown): GatewayBinding {
  if (!isMapping(gateway)) return {};
  const { host, port } = gateway;
  return {
    ...(typeof host === "string" && host.trim() ? { host } : {}),
    ...(typeof port === "number" && Number.isInteger(port) ? { port } : {}),
  };
}

/** The binding config.yaml itself records, ignoring the environment. Only well-typed
 *  values are returned, so a hand-broken file cannot be written back verbatim. */
export function gatewayFileBinding(configPath = CONFIG_PATH): GatewayBinding {
  try {
    const parsed = yaml.load(fs.readFileSync(configPath, "utf-8")) as { gateway?: unknown } | null;
    return gatewayBindingOf(parsed?.gateway);
  } catch {
    return {};
  }
}

/**
 * Replace any gateway value that came from JINN_HOST/JINN_PORT with what config.yaml
 * holds, so no writer can persist this process's binding. A value that differs from the
 * environment's is a deliberate edit and is left alone.
 */
export function withoutGatewayEnvValues<T>(
  config: T,
  opts: { env?: NodeJS.ProcessEnv; file?: GatewayBinding } = {},
): T {
  if (!isMapping(config)) return config;
  const current = config.gateway;
  if (!isMapping(current)) return config;

  const overrides = gatewayEnvOverrides(opts.env);
  const keys = (Object.keys(overrides) as (keyof GatewayBinding)[])
    .filter((key) => current[key] === overrides[key]);
  if (keys.length === 0) return config;

  const onFile = opts.file ?? gatewayFileBinding();
  const gateway = { ...current };
  for (const key of keys) {
    if (onFile[key] === undefined) delete gateway[key];
    else gateway[key] = onFile[key];
  }
  return { ...config, gateway };
}
