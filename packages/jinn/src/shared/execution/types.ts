import type { ResolvedMcpConfig } from "../types.js";

/** Where one engine turn runs. */
export type ExecutionTargetName = "local" | "bubblewrap" | "docker" | "ssh";

/** How the agent's workspace reaches the target. */
export type WorkspaceStaging = "in-place" | "copy";

export interface WorkspaceConfig {
  /**
   * Absolute directory the engine sees as its working directory. Defaults to
   * `JINN_HOME`, which keeps company docs and skills available but also puts
   * gateway state in reach. A deployment that wants a real trust boundary sets
   * this to a project directory outside `JINN_HOME`.
   */
  root?: string;
  /**
   * `in-place` runs on the configured directory. `copy` stages it into a
   * per-session directory and syncs changes back after each turn; it is only
   * accepted for targets that execute away from the host and only when the
   * workspace is not `JINN_HOME` or an ancestor/descendant of it.
   */
  staging?: WorkspaceStaging;
}

export type NetworkMode = "shared" | "deny" | "allowlist";

export interface NetworkConfig {
  /** Default `shared`. `deny` uses a network namespace; `allowlist` routes
   *  HTTP(S) through the gateway proxy and denies everything else. */
  mode?: NetworkMode;
  /** Hostnames for `allowlist`, e.g. `api.anthropic.com` or `*.openai.com`.
   *  A rule may pin a port with `host:port`; otherwise every port is allowed. */
  allow?: string[];
}

export interface BubblewrapConfig {
  /** Override the resolved `bwrap` binary. */
  bwrapPath?: string;
  /** Extra absolute paths to expose read-write. */
  writablePaths?: string[];
  /** Extra absolute paths to expose read-only. */
  readOnlyPaths?: string[];
}

export interface JinnMcpRuntime {
  /** Interpreter in the target. Defaults to `node`. */
  node?: string;
  /** Absolute path to the target's Jinn MCP `server-entry.js`. */
  entry?: string;
}

export interface DockerConfig {
  /** Image that contains the engine binaries and their runtime dependencies. */
  image?: string;
  /** How the built-in Jinn MCP server is launched inside the image. */
  jinnMcp?: JinnMcpRuntime;
  /** Engine name -> binary path inside the image. Defaults to the engine name
   *  resolved on PATH inside the container. */
  engineBins?: Record<string, string>;
  /** Extra `docker run` arguments, e.g. `--cpus`, `--memory`, `--pids-limit`. */
  extraArgs?: string[];
  /** `host` keeps loopback gateway and model APIs reachable; `none` is an
   *  offline container. `bridge` is not sufficient for the loopback gateway. */
  network?: "host" | "none" | "default";
}

export interface SshConfig {
  host?: string;
  /** How the built-in Jinn MCP server is launched on the remote host. */
  jinnMcp?: JinnMcpRuntime;
  user?: string;
  port?: number;
  /** OpenSSH identity file. The agent never sees it; only the runner reads it. */
  identityFile?: string;
  /** Absolute directory on the remote host that receives the workspace. */
  workspaceRoot?: string;
  /** Absolute home on the remote host for engine state. */
  homeRoot?: string;
  /** Engine name -> binary path on the remote host. Defaults to the engine name. */
  engineBins?: Record<string, string>;
  /** Extra arguments passed to every `ssh` invocation. */
  extraArgs?: string[];
}

export interface ExecutionConfig {
  target?: ExecutionTargetName;
  workspace?: WorkspaceConfig;
  network?: NetworkConfig;
  bubblewrap?: BubblewrapConfig;
  docker?: DockerConfig;
  ssh?: SshConfig;
}

/** What the dispatch layer knows before it picks a target. */
export interface ExecutionRequest {
  engineName: string;
  engineBin?: string;
  sessionId: string;
  mcpConfigPath?: string;
  resolvedMcp?: ResolvedMcpConfig;
  attachments?: string[];
}

/**
 * The process view one turn must use. Keeping this a lease rather than an engine
 * flag is what lets local, container, and remote execution share one engine
 * contract.
 */
export interface ExecutionLease {
  /** Wrapper to spawn; undefined means the engine's configured binary. */
  bin?: string;
  cwd: string;
  /** Paths the engine must use. Remote targets map them into their namespace. */
  mcpConfigPath?: string;
  /** Payload rewritten for a remote target; undefined means the host payload. */
  resolvedMcp?: ResolvedMcpConfig;
  attachments?: string[];
  /** Rewrite host paths in prompts for a target that uses a different namespace. */
  mapText?(value: string): string;
  /** Push target-side writes back to the host after each turn. */
  syncBack(): Promise<void>;
  /** Release per-process resources. Must be safe to call more than once. */
  cleanup(): Promise<void>;
}
