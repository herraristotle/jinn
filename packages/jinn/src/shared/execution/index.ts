/**
 * Execution target selection and lease construction.
 *
 * Engines stay ignorant of execution: they receive a `bin`, `cwd`, MCP path,
 * and attachments. This module is the only place that knows whether those point
 * at the host, a bubblewrap namespace, a container, or a remote host.
 */
import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../paths.js";
import { assertNotFilesystemRoot, assertStageable, resolveWorkspace } from "./workspace.js";
import { ensureWorkspaceStage, syncWorkspaceBack, type WorkspaceStage } from "./workspace-stage.js";
import { bubblewrapedEngineBin, sanitize } from "./bubblewrap.js";
import { dockerLoopbackHost, rewriteDockerLoopbackUrl, writeDockerWrapper } from "./docker.js";
import { writeSshWrapper, syncSshBack, mapSshPath, mapSshText, remoteAttachmentPath, type SshRunConfig } from "./ssh.js";
import { startAllowlistProxy, type AllowlistProxy } from "./network-proxy.js";
import type {
  ExecutionConfig,
  ExecutionLease,
  ExecutionRequest,
  JinnMcpRuntime,
  NetworkConfig,
} from "./types.js";
import type { McpServerConfig, ResolvedMcpConfig } from "../types.js";

const proxies = new Map<string, Promise<AllowlistProxy>>();

export async function prepareExecution(config: ExecutionConfig | undefined, request: ExecutionRequest): Promise<ExecutionLease> {
  const target = config?.target ?? "local";
  const workspace = resolveWorkspace(config);
  const network = config?.network ?? { mode: "shared" };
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
  const proxy = network.mode === "allowlist" ? await allowlistProxy(network) : undefined;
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

async function prepareDocker(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): Promise<ExecutionLease> {
  requirePosixHost("docker");
  const docker = config?.docker;
  if (!docker?.image) throw new Error('execution.target "docker" requires execution.docker.image.');
  assertNotFilesystemRoot(workspace.root);
  const stage = dockerStage(request, workspace);
  const proxy = network.mode === "allowlist" ? await allowlistProxy(network) : undefined;
  const mcp = dockerMcp(request, docker);
  const bin = writeDockerWrapper(dockerOptions(docker, {
    request,
    workspace,
    mountSource: stage.mountSource,
    network,
    proxyUrl: proxy?.url,
    targetMcp: mcp.targetMcp,
  }));
  return lease({
    bin,
    cwd: workspace.root,
    ...(mcp.targetMcp ? { mcpConfigPath: mcp.targetMcp } : {}),
    ...(mcp.mapped ? { resolvedMcp: mcp.mapped } : {}),
    attachments: request.attachments,
    ...(stage.stage ? { stage: stage.stage } : {}),
  });
}

function dockerMcp(
  request: ExecutionRequest,
  docker: NonNullable<ExecutionConfig["docker"]>,
): { mapped?: ResolvedMcpConfig; targetMcp?: string } {
  const loopbackHost = dockerLoopbackHost();
  const gatewayUrl = process.env.JINN_GATEWAY_URL
    ? rewriteDockerLoopbackUrl(process.env.JINN_GATEWAY_URL, loopbackHost)
    : undefined;
  const mapped = mapMcpForTarget(request, {
    target: "docker",
    jinnHome: JINN_HOME,
    runtime: docker.jinnMcp,
    mapPath: (value) => value,
    ...(gatewayUrl ? { gatewayUrl } : {}),
    ...(loopbackHost ? { loopbackHost } : {}),
  });
  const targetMcp = mapped ? writeTargetMcpConfig(request.sessionId, mapped, "docker") : request.mcpConfigPath;
  return { ...(mapped ? { mapped } : {}), ...(targetMcp ? { targetMcp } : {}) };
}

function dockerStage(
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
): { mountSource: string; stage?: WorkspaceStage } {
  if (workspace.staging !== "copy") return { mountSource: workspace.root };
  assertStageable(workspace.root);
  const stage = ensureWorkspaceStage(request.sessionId, workspace.root);
  return { mountSource: stage.path, stage };
}

interface DockerOptionsContext {
  request: ExecutionRequest;
  workspace: ReturnType<typeof resolveWorkspace>;
  mountSource: string;
  network: NetworkConfig;
  proxyUrl: string | undefined;
  targetMcp: string | undefined;
}

function dockerOptions(
  docker: NonNullable<ExecutionConfig["docker"]>,
  context: DockerOptionsContext,
): Parameters<typeof writeDockerWrapper>[0] {
  const { request, workspace, mountSource, network, proxyUrl, targetMcp } = context;
  return {
    engineName: request.engineName,
    sessionId: request.sessionId,
    image: docker.image!,
    cwd: workspace.root,
    mountSource,
    ...(docker.engineBins ? { engineBins: docker.engineBins } : {}),
    ...(docker.extraArgs ? { extraArgs: docker.extraArgs } : {}),
    ...(docker.network ? { networkMode: docker.network } : {}),
    network,
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(targetMcp ? { mcpConfigPath: targetMcp } : {}),
    ...(request.attachments ? { attachments: request.attachments } : {}),
  };
}

async function prepareSsh(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): Promise<ExecutionLease> {
  requirePosixHost("ssh");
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
  const proxy = network.mode === "allowlist" ? await allowlistProxy(network) : undefined;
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

function lease(input: {
  bin?: string;
  cwd: string;
  mcpConfigPath?: string;
  resolvedMcp?: ResolvedMcpConfig;
  attachments?: string[];
  stage?: WorkspaceStage;
  mapText?: (value: string) => string;
  sync?: () => Promise<void>;
}): ExecutionLease {
  let syncing: Promise<void> | undefined;
  return {
    ...(input.bin ? { bin: input.bin } : {}),
    cwd: input.cwd,
    ...(input.mcpConfigPath ? { mcpConfigPath: input.mcpConfigPath } : {}),
    ...(input.resolvedMcp ? { resolvedMcp: input.resolvedMcp } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.mapText ? { mapText: input.mapText } : {}),
    syncBack: async () => {
      syncing ??= (async () => {
        await input.sync?.();
        if (input.stage) syncWorkspaceBack(input.stage);
      })().finally(() => {
        syncing = undefined;
      });
      await syncing;
    },
    cleanup: async () => {},
  };
}

interface McpTargetOptions {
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
function mapMcpForTarget(request: ExecutionRequest, options: McpTargetOptions): ResolvedMcpConfig | undefined {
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
function writeTargetMcpConfig(sessionId: string, payload: ResolvedMcpConfig, target: string): string {
  const safe = sanitize(sessionId);
  const dir = path.join(JINN_HOME, "tmp", "mcp", safe);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `config.${target}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  return file;
}

async function allowlistProxy(network: NetworkConfig): Promise<AllowlistProxy> {
  const allow = [...(network.allow ?? [])].sort();
  if (allow.length === 0) throw new Error('execution.network.mode "allowlist" requires execution.network.allow.');
  const key = allow.join("\n");
  let proxy = proxies.get(key);
  if (!proxy) {
    proxy = startAllowlistProxy(allow);
    proxies.set(key, proxy);
    proxy.catch(() => proxies.delete(key));
  }
  return proxy;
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
