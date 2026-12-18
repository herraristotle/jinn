/**
 * SSH execution target: the always-staged workspace, reverse-forwarded
 * loopback MCP ports, and path/text remapping for the remote host.
 */
import fs from "node:fs";
import path from "node:path";
import { assertStageable, resolveWorkspace } from "./workspace.js";
import {
  writeSshWrapper,
  syncSshBack,
  mapSshPath,
  mapSshText,
  remoteAttachmentPath,
  type SshRunConfig,
} from "./ssh.js";
import { mapMcpForTarget, writeTargetMcpConfig } from "./mcp-map.js";
import { sharedAllowlistProxy } from "./network-proxy.js";
import { lease } from "./lease.js";
import type { ExecutionConfig, ExecutionLease, ExecutionRequest, NetworkConfig } from "./types.js";
import type { McpServerConfig, ResolvedMcpConfig } from "../types.js";

export async function prepareSsh(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): Promise<ExecutionLease> {
  // A remote host cannot bind the local directory; every SSH turn is staged by
  // construction. Requiring the explicit value keeps the operator aware.
  if (workspace.staging !== "copy") {
    throw new Error('execution.target "ssh" requires execution.workspace.staging "copy".');
  }
  assertStageable(workspace.root);
  if (network.mode === "deny") {
    throw new Error('execution.target "ssh" cannot enforce network.mode "deny" on the remote host.');
  }
  const ssh = config?.ssh;
  if (!ssh?.host) throw new Error('execution.target "ssh" requires execution.ssh.host.');
  if (!ssh.workspaceRoot) throw new Error('execution.target "ssh" requires execution.ssh.workspaceRoot.');
  const proxy = network.mode === "allowlist" ? await sharedAllowlistProxy(network) : undefined;
  const bin = writeSshWrapper(sshOptions(request, ssh, workspace, network, proxy?.url));
  return sshLease(bin, request, ssh, workspace);
}

function sshOptions(
  request: ExecutionRequest,
  ssh: NonNullable<ExecutionConfig["ssh"]>,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
  proxyUrl: string | undefined,
): Parameters<typeof writeSshWrapper>[0] {
  const forwardPorts = requestForwardPorts(request);
  return {
    engineName: request.engineName,
    sessionId: request.sessionId,
    localWorkspace: workspace.root,
    remoteWorkspace: ssh.workspaceRoot!,
    ssh,
    network,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(request.mcpConfigPath ? { mcpConfigPath: request.mcpConfigPath } : {}),
    ...(request.attachments ? { attachments: request.attachments } : {}),
    ...(forwardPorts.length ? { forwardPorts } : {}),
  };
}

/** Loopback MCP endpoints keep their URL on SSH; reverse-forward their ports. */
function requestForwardPorts(request: ExecutionRequest): number[] {
  const payload = request.resolvedMcp
    ?? (request.mcpConfigPath
      ? JSON.parse(fs.readFileSync(request.mcpConfigPath, "utf8")) as ResolvedMcpConfig
      : undefined);
  if (!payload) return [];
  const ports = new Set<number>();
  for (const server of Object.values(payload.mcpServers)) {
    const port = loopbackPort(server);
    if (port !== undefined) ports.add(port);
  }
  return [...ports];
}

function loopbackPort(server: McpServerConfig): number | undefined {
  if (!("url" in server) || typeof server.url !== "string") return undefined;
  try {
    const url = new URL(server.url);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) return undefined;
    return Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  } catch {
    // Config validation reports malformed URLs; an opaque value passes through.
    return undefined;
  }
}

function sshLease(
  bin: string,
  request: ExecutionRequest,
  ssh: NonNullable<ExecutionConfig["ssh"]>,
  workspace: ReturnType<typeof resolveWorkspace>,
): ExecutionLease {
  const configPath = bin.replace(/\.sh$/, ".json");
  const runConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as SshRunConfig;
  // The engine builds prompts and argv from these values. They must already be
  // remote paths; the runner copies the referenced files before it starts.
  const remoteAttachments = request.attachments?.map((attachment) => remoteAttachmentPath(runConfig, attachment));
  const mapped = mapMcpForTarget(request, {
    target: "ssh",
    jinnHome: runConfig.remoteJinnHome,
    runtime: ssh.jinnMcp,
    mapPath: (value) => mapSshPath(runConfig, value),
    gatewayUrl: process.env.JINN_GATEWAY_URL,
  });
  const localMcp = mapped ? writeTargetMcpConfig(request.sessionId, mapped, "ssh") : undefined;
  if (localMcp) {
    runConfig.mcpConfigPath = localMcp;
    fs.writeFileSync(configPath, JSON.stringify(runConfig), { mode: 0o600 });
  }
  const remoteMcp = localMcp
    ? path.posix.join(runConfig.remoteJinnHome, "tmp", "mcp", path.basename(localMcp))
    : request.mcpConfigPath
      ? path.posix.join(runConfig.remoteJinnHome, "tmp", "mcp", path.basename(request.mcpConfigPath))
      : undefined;
  return lease({
    bin,
    cwd: workspace.root,
    ...(remoteMcp ? { mcpConfigPath: remoteMcp } : {}),
    ...(mapped ? { resolvedMcp: mapped } : {}),
    ...(remoteAttachments ? { attachments: remoteAttachments } : {}),
    mapText: (value) => mapSshText(runConfig, value),
    sync: async () => {
      await syncSshBack(runConfig);
    },
  });
}
