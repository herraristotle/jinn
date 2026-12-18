/**
 * Execution target selection and lease construction.
 *
 * Engines stay ignorant of execution: they receive a `bin`, `cwd`, MCP path,
 * and attachments. This module is the only place that knows whether those point
 * at the host, a bubblewrap namespace, a container, or a remote host.
 *
 * The host targets are built here; the container and remote targets live in
 * docker-lease.ts and ssh-lease.ts with the MCP rewriting they share in
 * mcp-map.ts, so this file stays a selection layer instead of accumulating
 * every target's validation.
 */
import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../paths.js";
import { assertNotFilesystemRoot, resolveWorkspace } from "./workspace.js";
import { bubblewrapedEngineBin, sanitize } from "./bubblewrap.js";
import { sharedAllowlistProxy } from "./network-proxy.js";
import { lease } from "./lease.js";
import { prepareDocker } from "./docker-lease.js";
import { prepareSsh } from "./ssh-lease.js";
import type { ExecutionConfig, ExecutionLease, ExecutionRequest, ExecutionTargetName, NetworkConfig } from "./types.js";

function targetSelection(config: ExecutionConfig | undefined): { target: ExecutionTargetName; network: NetworkConfig } {
  return { target: config?.target ?? "local", network: config?.network ?? { mode: "shared" } };
}

export async function prepareExecution(config: ExecutionConfig | undefined, request: ExecutionRequest): Promise<ExecutionLease> {
  const { target, network } = targetSelection(config);
  const workspace = resolveWorkspace(config);
  // The POSIX-only gate sits with target selection because the docker and ssh
  // builders import their lease plumbing from this module and cannot import
  // the check back without a cycle.
  if (target === "docker" || target === "ssh") requirePosixHost(target);
  switch (target) {
    case "local": return prepareLocal(request, workspace, network);
    case "bubblewrap": return prepareBubblewrap(config, request, workspace, network);
    case "docker": return prepareDocker(config, request, workspace, network);
    case "ssh": return prepareSsh(config, request, workspace, network);
    default: throw new Error(`Unknown execution target "${target satisfies never}".`);
  }
}

/**
 * The target wrappers are POSIX shell programs because every engine accepts a
 * `bin` path and no additional argv. A native Windows host cannot execute them
 * through that contract; fail closed and point at WSL2 instead of producing a
 * wrapper that the engine cannot start.
 */
function requirePosixHost(target: "docker" | "ssh"): void {
  if (process.platform === "win32") {
    throw new Error(`The ${target} execution target requires a POSIX host; use WSL2 on Windows.`);
  }
}

function prepareLocal(
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): ExecutionLease {
  if (workspace.staging === "copy") {
    throw new Error('execution.workspace.staging "copy" requires target "docker" or "ssh".');
  }
  if (network.mode !== "shared") {
    throw new Error(`execution.network.mode "${network.mode}" requires target "bubblewrap", "docker", or "ssh".`);
  }
  return lease({
    ...(request.engineBin ? { bin: request.engineBin } : {}),
    cwd: workspace.root,
    ...(request.mcpConfigPath ? { mcpConfigPath: request.mcpConfigPath } : {}),
    ...(request.attachments ? { attachments: request.attachments } : {}),
  });
}

async function prepareBubblewrap(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): Promise<ExecutionLease> {
  if (workspace.staging === "copy") {
    throw new Error('execution.workspace.staging "copy" requires target "docker" or "ssh".');
  }
  assertNotFilesystemRoot(workspace.root);
  const proxy = network.mode === "allowlist" ? await sharedAllowlistProxy(network) : undefined;
  const bin = bubblewrapedEngineBin(bubblewrapOptions(config, request, workspace, network, proxy?.url));
  return lease({ bin, cwd: workspace.root, mcpConfigPath: request.mcpConfigPath, attachments: request.attachments });
}

function bubblewrapOptions(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
  proxyUrl: string | undefined,
): Parameters<typeof bubblewrapedEngineBin>[0] {
  const options = config?.bubblewrap;
  return {
    engineName: request.engineName,
    sessionId: request.sessionId,
    bin: request.engineBin,
    cwd: workspace.root,
    network,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(options?.bwrapPath ? { bwrapPath: options.bwrapPath } : {}),
    ...(options?.writablePaths ? { writablePaths: options.writablePaths } : {}),
    ...(options?.readOnlyPaths ? { readOnlyPaths: options.readOnlyPaths } : {}),
  };
}

/** Remove stages for sessions that no longer exist. Control-plane only. */
export function pruneExecutionStages(activeSessionIds: ReadonlySet<string>): void {
  const root = path.join(JINN_HOME, "tmp", "execution", "workspaces");
  if (!fs.existsSync(root)) return;
  const active = new Set([...activeSessionIds].map(sanitize));
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !active.has(entry.name)) {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
    }
  }
}

export type { ExecutionLease, ExecutionRequest, ExecutionConfig, ExecutionTargetName } from "./types.js";
