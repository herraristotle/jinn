/**
 * Docker execution target: config validation, optional workspace staging, MCP
 * mapping for the container, and the wrapper that engines execute.
 */
import { JINN_HOME } from "../paths.js";
import { assertNotFilesystemRoot, assertStageable, resolveWorkspace } from "./workspace.js";
import { ensureWorkspaceStage, type WorkspaceStage } from "./workspace-stage.js";
import { dockerLoopbackHost, rewriteDockerLoopbackUrl, writeDockerWrapper } from "./docker.js";
import { mapMcpForTarget, writeTargetMcpConfig } from "./mcp-map.js";
import { sharedAllowlistProxy } from "./network-proxy.js";
import { lease } from "./lease.js";
import type { ExecutionConfig, ExecutionLease, ExecutionRequest, NetworkConfig } from "./types.js";
import type { ResolvedMcpConfig } from "../types.js";

export async function prepareDocker(
  config: ExecutionConfig | undefined,
  request: ExecutionRequest,
  workspace: ReturnType<typeof resolveWorkspace>,
  network: NetworkConfig,
): Promise<ExecutionLease> {
  const docker = config?.docker;
  if (!docker?.image) throw new Error('execution.target "docker" requires execution.docker.image.');
  assertNotFilesystemRoot(workspace.root);
  const stage = dockerStage(request, workspace);
  const proxy = network.mode === "allowlist" ? await sharedAllowlistProxy(network) : undefined;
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
