/**
 * Docker target.
 *
 * The workspace is mounted at the same absolute path inside the container, so
 * engine args, MCP config paths, and transcripts retain their host names. With
 * staging, a per-session copy is mounted at the workspace path and synced back
 * after each turn by the lease.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JINN_HOME, HOOK_RELAY_SCRIPT } from "../paths.js";
import { INSTANCE_STATIC_PATHS } from "./workspace.js";
import { resolveBin } from "../resolve-bin.js";
import { ENGINE_BINARIES, ENGINE_STATE_PATHS, HOME_READ_ONLY_PATHS, sanitize, shellQuote } from "./bubblewrap.js";
import type { NetworkConfig } from "./types.js";
import { engineEnvironmentNames } from "./env.js";

export interface DockerWrapperOptions {
  engineName: string;
  sessionId: string;
  image: string;
  /** Path the engine sees. */
  cwd: string;
  /** Host path mounted at `cwd` (stage or the workspace itself). */
  mountSource: string;
  hostHome?: string;
  engineBins?: Record<string, string>;
  extraArgs?: string[];
  network: NetworkConfig;
  networkMode?: "host" | "none" | "default";
  mcpConfigPath?: string;
  attachments?: string[];
  /** Loopback allowlist proxy URL, when network.mode is allowlist. */
  proxyUrl?: string;
  /** Test seam. */
  wrapperDir?: string;
  dockerPath?: string;
}

export interface DockerRendered {
  script: string;
  engineBin: string;
}

export function writeDockerWrapper(options: DockerWrapperOptions): string {
  const wrapperDir = options.wrapperDir ?? path.join(JINN_HOME, "tmp", "execution", "bin");
  fs.mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  const wrapperPath = path.join(wrapperDir, `docker-${sanitize(options.engineName)}-${sanitize(options.sessionId)}.sh`);
  const tempPath = `${wrapperPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, renderDockerWrapper(options).script, { mode: 0o700 });
  fs.renameSync(tempPath, wrapperPath);
  return wrapperPath;
}


function dockerMounts(options: DockerWrapperOptions, homeDir: string): string[] {
  const mounts: string[] = [];
  const addMount = (source: string, target: string, mode: "rw" | "ro") => {
    if (!fs.existsSync(source)) return;
    mounts.push("--mount", `type=bind,source=${source},target=${target}${mode === "ro" ? ",readonly" : ""}`);
  };

  addMount(options.mountSource, options.cwd, "rw");
  for (const relative of ENGINE_STATE_PATHS) addMount(path.join(homeDir, relative), path.join(homeDir, relative), "rw");
  for (const relative of HOME_READ_ONLY_PATHS) addMount(path.join(homeDir, relative), path.join(homeDir, relative), "ro");

  // Only this session's scratch directories. Mounting the parent would hand one
  // container every session's MCP config, Codex overlay, and Pi extension.
  const safe = sanitize(options.sessionId);
  for (const relative of [
    `tmp/mcp/${safe}`,
    `tmp/codex-homes/${safe}`,
    `tmp/opencode-config/${safe}`,
    `tmp/pi-mcp/${safe}`,
    "tmp/settings",
  ]) {
    const candidate = path.join(JINN_HOME, relative);
    addMount(candidate, candidate, "rw");
  }
  for (const relative of INSTANCE_STATIC_PATHS) {
    addMount(path.join(JINN_HOME, relative), path.join(JINN_HOME, relative), "ro");
  }
  // Warm engine state is per-session; never mount another session's directory.
  for (const relative of [`sessions/${options.sessionId}/omp-session`, `sessions/${options.sessionId}/pi-session`]) {
    addMount(path.join(JINN_HOME, relative), path.join(JINN_HOME, relative), "rw");
  }
  addMount(HOOK_RELAY_SCRIPT, HOOK_RELAY_SCRIPT, "ro");
  // The built-in MCP server falls back to gateway.json when its env is clean.
  addMount(path.join(JINN_HOME, "gateway.json"), path.join(JINN_HOME, "gateway.json"), "ro");
  for (const attachment of options.attachments ?? []) {
    addMount(path.dirname(attachment), path.dirname(attachment), "ro");
  }
  if (options.mcpConfigPath) {
    addMount(path.dirname(options.mcpConfigPath), path.dirname(options.mcpConfigPath), "ro");
  }
  return mounts;
}

/**
 * Docker Desktop on macOS cannot reach the host's loopback from a container.
 * It exposes the host as `host.docker.internal` through the default bridge.
 */
export function dockerLoopbackHost(platform = process.platform): string | undefined {
  return platform === "darwin" ? "host.docker.internal" : undefined;
}

export function rewriteDockerLoopbackUrl(value: string, host = dockerLoopbackHost()): string {
  if (!host) return value;
  try {
    const url = new URL(value);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) return value;
    url.hostname = host;
    return url.toString();
  } catch {
    return value;
  }
}

function dockerArgs(
  options: DockerWrapperOptions,
  homeDir: string,
  engineBin: string,
  mounts: string[],
): string[] {
  const raw = (value: string) => `\u0000${value}`;
  const loopback = dockerLoopbackHost();
  const args: string[] = [
    "run", "--rm", "--init", "-i", raw("$TTY"),
    "--name", raw(`jinn-${sanitize(options.engineName)}-${sanitize(options.sessionId)}-$$`),
    "--workdir", options.cwd,
    "--user", raw('"$(id -u):$(id -g)"'),
    "--env", `HOME=${homeDir}`,
    "--env", `JINN_HOME=${JINN_HOME}`,
    ...engineEnvironmentNames()
      .filter((key) => !(loopback && key === "JINN_GATEWAY_URL"))
      .flatMap((key) => ["--env", key]),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=2048",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
  ];
  const network = dockerNetwork(options, loopback);
  args.push("--network", network);
  if (loopback && network !== "none") {
    args.push("--add-host", "host.docker.internal:host-gateway");
  }
  if (options.proxyUrl) proxyArgs(args, rewriteDockerLoopbackUrl(options.proxyUrl, loopback));
  const gatewayUrl = process.env.JINN_GATEWAY_URL;
  if (loopback && gatewayUrl) {
    args.push("--env", `JINN_GATEWAY_URL=${rewriteDockerLoopbackUrl(gatewayUrl, loopback)}`);
  }
  for (const mount of mounts) args.push(mount);
  for (const extra of options.extraArgs ?? []) args.push(extra);
  args.push(options.image, engineBin, "$@");
  return args;
}

function dockerNetwork(options: DockerWrapperOptions, loopback: string | undefined): string {
  if (options.network.mode === "deny" || options.networkMode === "none") return "none";
  if (loopback) return "default";
  if (options.network.mode === "allowlist") return "host";
  return options.networkMode ?? "host";
}

function proxyArgs(args: string[], proxyUrl: string): void {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    args.push("--env", `${key}=${proxyUrl}`);
  }
  const noProxy = ["127.0.0.1", "localhost", "::1", "host.docker.internal"].join(",");
  args.push("--env", `NO_PROXY=${noProxy}`, "--env", `no_proxy=${noProxy}`);
}

function renderDockerScript(docker: string, args: string[]): string {
  return [
    "#!/bin/sh",
    "# Generated by Jinn. Edit config.yaml, not this file.",
    "if [ -t 0 ] && [ -t 1 ]; then TTY='-t'; else TTY=''; fi",
    `exec ${shellQuote(docker)} \\`,
    ...args.map((arg, index) => {
      const rendered = arg === "$@" ? '"$@"'
        : arg.startsWith("\u0000") ? arg.slice(1)
          : shellQuote(arg);
      return `  ${rendered}${index === args.length - 1 ? "" : " \\"}`;
    }),
    "",
  ].join("\n");
}

export function renderDockerWrapper(options: DockerWrapperOptions): DockerRendered {
  const homeDir = path.resolve(options.hostHome ?? os.homedir());
  const engineBin = options.engineBins?.[options.engineName] ?? ENGINE_BINARIES[options.engineName];
  if (!engineBin) throw new Error(`The Docker target does not know where the ${options.engineName} engine binary lives.`);

  const mounts = dockerMounts(options, homeDir);
  const docker = options.dockerPath ?? resolveBin("docker");
  const args = dockerArgs(options, homeDir, engineBin, mounts);
  const script = renderDockerScript(docker, args);
  return { script, engineBin };
}
