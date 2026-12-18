import path from "node:path";
import { parseAllowlist } from "./execution/network-proxy.js";

/**
 * Shape-check the execution block. A bad target, relative path, or missing
 * target-specific field fails at boot, not at the first turn where it would look
 * like an engine failure.
 */
export function validateExecution(execution: unknown): string[] {
  if (execution === undefined) return [];
  if (typeof execution !== "object" || execution === null || Array.isArray(execution)) {
    return ["execution must be a mapping"];
  }
  const e = execution as Record<string, unknown>;
  const problems: string[] = [];
  const targets = ["local", "bubblewrap", "docker", "ssh"];
  if (e.target !== undefined && (typeof e.target !== "string" || !targets.includes(e.target))) {
    problems.push('execution.target must be one of "local", "bubblewrap", "docker", "ssh"');
  }

  problems.push(...validateWorkspace(e.workspace));
  problems.push(...validateNetwork(e.network));
  problems.push(...validateBubblewrap(e.bubblewrap));
  problems.push(...validateDocker(e.docker));
  problems.push(...validateSsh(e.ssh));
  problems.push(...validateTargetRequirements(e, workspaceOf(e), networkOf(e)));
  return problems;
}

function workspaceOf(execution: Record<string, unknown>): Record<string, unknown> | undefined {
  return isMapping(execution.workspace) ? execution.workspace : undefined;
}

function networkOf(execution: Record<string, unknown>): Record<string, unknown> | undefined {
  return isMapping(execution.network) ? execution.network : undefined;
}

function validateWorkspace(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return ["execution.workspace must be a mapping"];
  const problems: string[] = [];
  if (value.root !== undefined && !isAbsolutePath(value.root)) {
    problems.push("execution.workspace.root must be an absolute path");
  }
  if (value.staging !== undefined && value.staging !== "in-place" && value.staging !== "copy") {
    problems.push('execution.workspace.staging must be "in-place" or "copy"');
  }
  return problems;
}

/** The `allow` rules alone: array shape first, then the host list through the
 *  same parser the gateway uses at runtime — a list that would be rejected on
 *  first use is rejected here instead, at the same boundary as every other
 *  config mistake. */
function validateNetworkAllow(value: Record<string, unknown>): string[] {
  if (value.allow === undefined) return [];
  if (!Array.isArray(value.allow) || value.allow.some((host) => typeof host !== "string" || !host.trim())) {
    return ["execution.network.allow must be an array of non-empty host names"];
  }
  try {
    parseAllowlist(value.allow as string[]);
  } catch (error) {
    return [error instanceof Error ? error.message : "execution.network.allow is invalid"];
  }
  return [];
}

function validateNetwork(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return ["execution.network must be a mapping"];
  const problems: string[] = [];
  if (value.mode !== undefined && !["shared", "deny", "allowlist"].includes(String(value.mode))) {
    problems.push('execution.network.mode must be "shared", "deny", or "allowlist"');
  }
  problems.push(...validateNetworkAllow(value));
  if (value.mode === "allowlist" && (!Array.isArray(value.allow) || value.allow.length === 0)) {
    problems.push('execution.network.mode "allowlist" requires execution.network.allow');
  }
  return problems;
}

function validateBubblewrap(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return ["execution.bubblewrap must be a mapping"];
  const problems: string[] = [];
  if (value.bwrapPath !== undefined && !isAbsolutePath(value.bwrapPath)) {
    problems.push("execution.bubblewrap.bwrapPath must be an absolute path");
  }
  for (const key of ["writablePaths", "readOnlyPaths"] as const) {
    const paths = value[key];
    if (paths !== undefined && (!Array.isArray(paths) || paths.some((entry) => !isAbsolutePath(entry)))) {
      problems.push(`execution.bubblewrap.${key} must be an array of absolute paths`);
    }
  }
  return problems;
}

function validateDocker(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return ["execution.docker must be a mapping"];
  const problems: string[] = [];
  if (value.image !== undefined && (typeof value.image !== "string" || !value.image.trim())) {
    problems.push("execution.docker.image must be a non-empty string");
  }
  if (value.network !== undefined && !["host", "none", "default"].includes(String(value.network))) {
    problems.push('execution.docker.network must be "host", "default", or "none"');
  }
  problems.push(...validateStringMap(value.engineBins, "execution.docker.engineBins"));
  problems.push(...validateStringArray(value.extraArgs, "execution.docker.extraArgs"));
  problems.push(...validateJinnMcp(value.jinnMcp, "execution.docker.jinnMcp", false));
  return problems;
}

function sshHostProblem(host: unknown): string | undefined {
  if (host !== undefined && (typeof host !== "string" || !host.trim())) {
    return "execution.ssh.host must be a non-empty string";
  }
  return undefined;
}

function validateSshScalars(value: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (value.port !== undefined && (!Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535)) {
    problems.push("execution.ssh.port must be an integer between 1 and 65535");
  }
  if (value.identityFile !== undefined && !isAbsolutePath(value.identityFile)) {
    problems.push("execution.ssh.identityFile must be an absolute path");
  }
  return problems;
}

function validateSsh(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return ["execution.ssh must be a mapping"];
  const problems: string[] = [];
  const hostProblem = sshHostProblem(value.host);
  if (hostProblem) problems.push(hostProblem);
  for (const key of ["workspaceRoot", "homeRoot"] as const) {
    if (value[key] !== undefined && !isPosixAbsolutePath(value[key])) {
      problems.push(`execution.ssh.${key} must be an absolute POSIX path`);
    }
  }
  problems.push(...validateSshScalars(value));
  problems.push(...validateStringMap(value.engineBins, "execution.ssh.engineBins"));
  problems.push(...validateStringArray(value.extraArgs, "execution.ssh.extraArgs"));
  problems.push(...validateJinnMcp(value.jinnMcp, "execution.ssh.jinnMcp", false));
  return problems;
}

function validateDockerTargetRequirements(docker: unknown): string[] {
  if (isMapping(docker) && typeof docker.image === "string" && docker.image.trim()) return [];
  return ['execution.target "docker" requires execution.docker.image'];
}

function validateSshTargetRequirements(
  ssh: unknown,
  workspace: Record<string, unknown> | undefined,
  network: Record<string, unknown> | undefined,
): string[] {
  const problems: string[] = [];
  if (!isMapping(ssh) || typeof ssh.host !== "string" || !ssh.host.trim()) {
    problems.push('execution.target "ssh" requires execution.ssh.host');
  }
  if (!isMapping(ssh) || !isPosixAbsolutePath(ssh.workspaceRoot)) {
    problems.push('execution.target "ssh" requires an absolute execution.ssh.workspaceRoot');
  }
  if (!workspace || workspace.staging !== "copy") {
    problems.push('execution.target "ssh" requires execution.workspace.staging "copy"');
  }
  if (network?.mode === "deny") {
    problems.push('execution.target "ssh" cannot enforce network.mode "deny" on the remote host');
  }
  return problems;
}

function validateTargetRequirements(
  execution: Record<string, unknown>,
  workspace: Record<string, unknown> | undefined,
  network: Record<string, unknown> | undefined,
): string[] {
  const problems: string[] = [];
  const target = typeof execution.target === "string" ? execution.target : "local";
  if (target === "docker") problems.push(...validateDockerTargetRequirements(execution.docker));
  if (target !== "ssh") return problems;
  problems.push(...validateSshTargetRequirements(execution.ssh, workspace, network));
  return problems;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsolutePath(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && path.isAbsolute(value);
}

function isPosixAbsolutePath(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\\");
}

function validateStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    return [`${label} must be an array of non-empty strings`];
  }
  return [];
}

/** The `entry` rules depend on where the config file lives: a non-empty string
 *  first, then an absolute path for a local entry or an absolute POSIX path for
 *  one that runs in a container or on a remote host. */
function jinnMcpEntryProblems(entry: unknown, label: string, absoluteLocal: boolean): string[] {
  if (entry === undefined) return [];
  if (typeof entry !== "string" || !entry.trim()) return [`${label}.entry must be a non-empty string`];
  if (absoluteLocal && !isAbsolutePath(entry)) return [`${label}.entry must be an absolute path`];
  if (!absoluteLocal && !isPosixAbsolutePath(entry)) return [`${label}.entry must be an absolute POSIX path`];
  return [];
}

function validateJinnMcp(value: unknown, label: string, absoluteLocal: boolean): string[] {
  if (value === undefined) return [];
  if (!isMapping(value)) return [`${label} must be a mapping`];
  const problems: string[] = [];
  if (value.node !== undefined && (typeof value.node !== "string" || !value.node.trim())) {
    problems.push(`${label}.node must be a non-empty string`);
  }
  problems.push(...jinnMcpEntryProblems(value.entry, label, absoluteLocal));
  return problems;
}

function validateStringMap(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!isMapping(value) || Object.values(value).some((entry) => typeof entry !== "string" || !entry.trim())) {
    return [`${label} must map engine names to non-empty strings`];
  }
  return [];
}
