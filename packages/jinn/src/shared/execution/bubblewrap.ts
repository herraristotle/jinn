/**
 * Linux bubblewrap target.
 *
 * The engine gets a tmpfs root with a system whitelist, its workspace, and its
 * own state directories. The rest of the host, including the user's home, is
 * absent. The wrapper keeps the engine's argv and environment so PTY rendering,
 * MCP config paths, and resume transcripts keep working.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JINN_HOME } from "../paths.js";
import { resolveBin } from "../resolve-bin.js";
import type { NetworkConfig } from "./types.js";

/** The binary each engine name resolves before the target wrapper is applied. */
export const ENGINE_BINARIES: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
  grok: "grok",
  hermes: "hermes",
  pi: "pi",
  opencode: "opencode",
  omp: "omp",
};

/** Engine state that outlives one turn, relative to the real home. */
export const ENGINE_STATE_PATHS = [
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".grok",
  ".hermes",
  ".pi",
  ".omp",
  ".bun",
  ".npm",
  ".local/share/opencode",
  ".local/share/omp",
  ".config/opencode",
] as const;

/** Read-only files engine tools expect in a normal home. */
export const HOME_READ_ONLY_PATHS = [".gitconfig", ".config/git"] as const;

const SYSTEM_READ_PATHS = [
  "/usr",
  "/etc/ca-certificates",
  "/etc/ssl",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/localtime",
  "/etc/timezone",
  "/etc/gitconfig",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
] as const;

export interface BubblewrapWrapperOptions {
  engineName: string;
  sessionId: string;
  bin?: string;
  cwd: string;
  homeDir?: string;
  network: NetworkConfig;
  /** Set when network.mode is allowlist. */
  proxyUrl?: string;
  bwrapPath?: string;
  writablePaths?: string[];
  readOnlyPaths?: string[];
  /** Test seam. */
  wrapperDir?: string;
}

export interface RenderedWrapper {
  script: string;
  realBin: string;
}

export function bubblewrapedEngineBin(options: BubblewrapWrapperOptions): string {
  return writeBubblewrapWrapper(options);
}

export function writeBubblewrapWrapper(options: BubblewrapWrapperOptions): string {
  if (process.platform !== "linux") {
    throw new Error("The bubblewrap execution target requires Linux.");
  }
  const wrapperDir = options.wrapperDir ?? path.join(JINN_HOME, "tmp", "execution", "bin");
  fs.mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  ensureEngineStateDirs(path.resolve(options.homeDir ?? os.homedir()));
  const wrapperPath = path.join(wrapperDir, `${sanitize(options.engineName)}-${sanitize(options.sessionId)}.sh`);
  const tempPath = `${wrapperPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, renderBubblewrapWrapper(options).script, { mode: 0o700 });
  fs.renameSync(tempPath, wrapperPath);
  return wrapperPath;
}

/** Pure renderer, exported so the exact bwrap argument list is unit-testable. */
export function renderBubblewrapWrapper(options: BubblewrapWrapperOptions): RenderedWrapper {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const cwd = path.resolve(options.cwd);
  const bwrapPath = options.bwrapPath ?? resolveBin("bwrap");
  const engineBinary = ENGINE_BINARIES[options.engineName];
  if (!engineBinary) {
    throw new Error(`The bubblewrap target does not know where the ${options.engineName} engine binary lives.`);
  }
  const realBin = resolveBin(engineBinary, options.bin);
  const networkMode = options.network.mode ?? "shared";
  if (networkMode === "allowlist" && !options.proxyUrl) {
    throw new Error("An allowlist network policy requires a proxy URL.");
  }

  const writable = uniquePaths([
    cwd,
    ...ENGINE_STATE_PATHS.map((relative) => path.join(homeDir, relative)),
    ...(options.writablePaths ?? []),
  ]).filter(exists);
  const readOnly = uniquePaths([
    ...HOME_READ_ONLY_PATHS.map((relative) => path.join(homeDir, relative)),
    ...binarySupportPaths(realBin),
    ...mcpSupportRoot(),
    ...(options.readOnlyPaths ?? []),
  ]).filter(exists);

  const args = buildBubblewrapArgs({ realBin, cwd, writable, readOnly, networkMode });
  const env = proxyEnv(networkMode, options.proxyUrl);
  const script = renderBubblewrapScript({ bwrapPath, args, env });
  return { script, realBin };
}


interface BubblewrapArgsInput {
  realBin: string;
  cwd: string;
  writable: string[];
  readOnly: string[];
  networkMode: "shared" | "deny" | "allowlist";
}

function buildBubblewrapArgs(input: BubblewrapArgsInput): string[] {
  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--tmpfs", "/",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
  ];
  const created = new Set(["/", "/proc", "/dev", "/tmp"]);
  const mounted = new Set<string>();
  for (const target of SYSTEM_READ_PATHS.filter(exists)) {
    addMount(args, created, mounted, target, "ro");
  }
  for (const target of protectWritablePaths(input.readOnly, input.writable)) {
    addMount(args, created, mounted, target, "ro");
  }
  for (const target of input.writable) {
    addMount(args, created, mounted, target, "rw");
  }
  if (input.networkMode === "deny") args.push("--unshare-net");
  args.push("--chdir", input.cwd, "--", input.realBin, "$@");
  return args;
}

function proxyEnv(networkMode: string, proxyUrl: string | undefined): string[] {
  if (networkMode !== "allowlist" || !proxyUrl) return [];
  const env = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]
    .map((key) => `export ${key}=${shellQuote(proxyUrl)}`);
  env.push("export NO_PROXY='127.0.0.1,localhost,::1'");
  env.push("export no_proxy='127.0.0.1,localhost,::1'");
  return env;
}

function renderBubblewrapScript(input: { bwrapPath: string; args: string[]; env: string[] }): string {
  return [
    "#!/bin/sh",
    "# Generated by Jinn. Edit config.yaml, not this file.",
    ...input.env,
    `exec ${shellQuote(input.bwrapPath)} \\`,
    ...input.args.map((arg, index) =>
      `  ${arg === "$@" ? '"$@"' : shellQuote(arg)}${index === input.args.length - 1 ? "" : " \\"}`,
    ),
    "",
  ].join("\n");
}
/**
 * A tmpfs root has no writable home. Bind only the engine state directories,
 * but create them first: an engine that has never run on this host otherwise
 * cannot create its own config directory and fails at startup.
 */
function ensureEngineStateDirs(homeDir: string): void {
  for (const relative of ENGINE_STATE_PATHS) {
    const target = path.join(homeDir, relative);
    const parent = path.extname(relative) ? path.dirname(target) : target;
    try {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    } catch {
      // A read-only home is reported when bwrap tries to bind it.
    }
  }
}

function binarySupportPaths(realBin: string): string[] {
  const candidates = [realBin, process.execPath];
  const paths: string[] = [];
  for (const candidate of candidates) {
    paths.push(path.dirname(candidate));
    try {
      paths.push(path.dirname(fs.realpathSync(candidate)));
    } catch {
      // The spawn itself produces the clear "not found" error.
    }
  }
  return paths;
}

function mcpSupportRoot(): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const guesses = [
    path.resolve(moduleDir, "../../../.."),
    path.resolve(moduleDir, "../../.."),
    process.cwd(),
  ];
  return guesses.filter((candidate) => fs.existsSync(path.join(candidate, "package.json")));
}

function addMount(args: string[], created: Set<string>, mounted: Set<string>, candidate: string, access: "ro" | "rw"): void {
  const target = path.resolve(candidate);
  if (mounted.has(target)) return;
  for (const parent of parents(target)) {
    if (created.has(parent)) continue;
    args.push("--dir", parent);
    created.add(parent);
  }
  args.push(access === "ro" ? "--ro-bind" : "--bind", target, target);
  mounted.add(target);
  created.add(target);
}

function parents(candidate: string): string[] {
  const out: string[] = [];
  let current = path.dirname(candidate);
  while (current !== path.dirname(current)) {
    out.unshift(current);
    current = path.dirname(current);
  }
  return out;
}

function exists(candidate: string): boolean {
  try {
    fs.lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function uniquePaths(paths: string[]): string[] {
  return Array.from(new Set(paths.map((candidate) => path.resolve(candidate))));
}

function protectWritablePaths(readOnly: string[], writable: string[]): string[] {
  return readOnly.filter((candidate) =>
    !writable.some((target) =>
      candidate === target
      || candidate.startsWith(`${target}${path.sep}`)
      || target.startsWith(`${candidate}${path.sep}`)));
}

export function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** POSIX single-quote escaping for paths that may contain spaces or quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
