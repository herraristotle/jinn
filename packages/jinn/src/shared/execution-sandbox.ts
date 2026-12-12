/**
 * Execution sandbox for engine turns.
 *
 * Jinn's engine process is trusted code, but the CLI it drives is not: an agent
 * can be steered by a prompt, a repo file, or a compromised tool. The local
 * process sandbox gives that process a filesystem view with only the session
 * workspace and the engine's own state directories writable. The rest of the
 * host is read-only at most, and the user's home is replaced by a tmpfs before
 * the allowlisted paths are bound back in.
 *
 * The boundary is deliberately narrow and documented in
 * `docs/execution-sandbox.md`:
 *   - it isolates the filesystem, not the kernel or the network;
 *   - it does not sandbox the gateway, the MCP server, or the adapter;
 *   - it is Linux-only and uses bubblewrap.
 *
 * Engines receive a per-turn wrapper as their `bin`. The wrapper keeps the
 * engine's real argv and environment, so PTY rendering, MCP paths, and resume
 * transcripts keep working. It is regenerated atomically on every turn; an
 * engine that keeps an idle process alive only needs the path to remain.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JINN_HOME } from "./paths.js";
import { resolveBin } from "./resolve-bin.js";
import type { JinnConfig } from "./types.js";

/** The binary each engine name resolves before the wrapper is applied. */
const ENGINE_BINARIES: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
  grok: "grok",
  hermes: "hermes",
  pi: "pi",
  opencode: "opencode",
  omp: "omp",
};

/**
 * Engine state that must outlive one turn. These live under the real home and
 * are bound read-write into the otherwise empty sandbox home. Nothing here is
 * a general-purpose credential store: `.ssh`, `.aws`, `.gnupg`, cloud configs
 * and the gateway's own `JINN_HOME` siblings stay outside the mount set.
 */
const ENGINE_STATE_PATHS = [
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

/** Read-only files engine tools expect to find in a normal home. */
const HOME_READ_ONLY_PATHS = [".gitconfig", ".config/git"] as const;

const WRAPPER_DIR = path.join(JINN_HOME, "tmp", "sandbox-bin");

/**
 * The system tree the sandbox exposes read-only. This is the same shape as
 * Paperclip's local process sandbox: a tmpfs root, with only the loader,
 * toolchain, CA store, identity files, and resolver configuration mounted back
 * in. Nothing under /home, /root, /mnt, /media, or /srv survives.
 */
const SYSTEM_READ_PATHS = [
  // /bin, /sbin, /lib, /lib64 are symlinks into /usr on the supported
  // distributions; binding over the symlink we just created is an error, and
  // /usr is bound below.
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

export interface SandboxWrapperOptions {
  engineName: string;
  /** Engine config override (`engines.<name>.bin`), resolved against PATH. */
  bin?: string;
  /** Session workspace. Defaults to JINN_HOME, where every engine runs today. */
  cwd?: string;
  /** Real home to hide. Test seam; production uses `os.homedir()`. */
  homeDir?: string;
  bwrapPath?: string;
  /** Config extras. */
  writablePaths?: string[];
  readOnlyPaths?: string[];
  network?: boolean;
  /** Test seam. Production wrappers live under JINN_HOME/tmp/sandbox-bin. */
  wrapperDir?: string;
}

/**
 * Resolve the binary a turn should spawn. Returns `undefined` when sandboxing
 * is off, so callers can keep passing the original engine config unchanged.
 *
 * Fails closed: a configured sandbox that cannot be built is an error, never a
 * silent fallback to an unsandboxed process.
 */
export function sandboxedEngineBin(config: JinnConfig, engineName: string, override?: string): string | undefined {
  const sandbox = config.sandbox;
  if (!sandbox || (sandbox.mode ?? "off") === "off") return undefined;
  if (sandbox.mode !== "bubblewrap") {
    throw new Error(`Unknown sandbox mode "${sandbox.mode}"; expected "off" or "bubblewrap".`);
  }

  return writeSandboxWrapper({
    engineName,
    bin: override,
    writablePaths: sandbox.writablePaths,
    readOnlyPaths: sandbox.readOnlyPaths,
    network: sandbox.network,
  });
}

/**
 * Write the per-engine wrapper and return its absolute path. The file is
 * replaced atomically so a concurrent turn can never execute a half-written
 * script.
 */
export function writeSandboxWrapper(options: SandboxWrapperOptions): string {
  if (process.platform !== "linux") {
    throw new Error("The bubblewrap execution sandbox requires Linux.");
  }

  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const cwd = path.resolve(options.cwd ?? JINN_HOME);
  const bwrapPath = options.bwrapPath ?? resolveSandboxBin();
  const engineName = options.engineName;

  const engineBinary = ENGINE_BINARIES[engineName];
  if (!engineBinary) {
    throw new Error(`The bubblewrap sandbox does not know where the ${engineName} engine binary lives.`);
  }

  const realBin = resolveBin(engineBinary, options.bin);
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

  const script = renderWrapper({
    bwrapPath,
    realBin,
    cwd,
    homeDir,
    writable,
    readOnly,
    network: options.network ?? true,
  });

  const wrapperDir = options.wrapperDir ?? WRAPPER_DIR;
  fs.mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  const wrapperPath = path.join(wrapperDir, `${sanitize(engineName)}.sh`);
  const tempPath = `${wrapperPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, script, { mode: 0o700 });
  fs.renameSync(tempPath, wrapperPath);
  return wrapperPath;
}

/** Pure renderer, exported so the exact bwrap argument list is unit-testable. */
export function renderWrapper(input: {
  bwrapPath: string;
  realBin: string;
  cwd: string;
  homeDir: string;
  writable: string[];
  readOnly: string[];
  network: boolean;
}): string {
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
  if (!input.network) args.push("--unshare-net");

  args.push("--chdir", input.cwd, "--", input.realBin, "$@");

  return [
    "#!/bin/sh",
    "# Generated by Jinn. Edit config.yaml, not this file.",
    `exec ${shellQuote(input.bwrapPath)} \\`,
    ...args.map((arg, index) =>
      `  ${arg === "$@" ? '"$@"' : shellQuote(arg)}${index === args.length - 1 ? "" : " \\"}`,
    ),
    "",
  ].join("\n");
}

function resolveSandboxBin(): string {
  return resolveBin("bwrap");
}

/**
 * The engine binary, the Node that runs MCP servers, and the package root may
 * all sit under the home directory that the sandbox hides. Bind the directories
 * that contain them read-only at their real paths.
 */
function binarySupportPaths(realBin: string): string[] {
  const candidates = [realBin, process.execPath];
  const paths: string[] = [];
  for (const candidate of candidates) {
    paths.push(path.dirname(candidate));
    try {
      paths.push(path.dirname(fs.realpathSync(candidate)));
    } catch {
      // The spawn itself should produce the clear "not found" error.
    }
  }
  return paths;
}

/**
 * MCP server entry lives beside the compiled gateway. When Jinn is installed
 * under a home directory, that tree is hidden by the sandbox; bind the package
 * root read-only so the engine can still launch `jinn` MCP servers.
 */
function mcpSupportRoot(): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const guesses = [
    path.resolve(moduleDir, "../../.."),
    path.resolve(moduleDir, "../.."),
    process.cwd(),
  ];
  return guesses.filter((candidate) => fs.existsSync(path.join(candidate, "package.json")));
}

/** Mount one path, creating the parent directories the tmpfs root lacks. */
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

/**
 * A read-only bind applied after a writable bind would mask the workspace.
 * Drop a read-only path when it contains, or sits inside, a writable path; the
 * writable bind already gives the engine the access it needs.
 */
function protectWritablePaths(readOnly: string[], writable: string[]): string[] {
  return readOnly.filter((candidate) =>
    !writable.some((target) =>
      candidate === target
      || candidate.startsWith(`${target}${path.sep}`)
      || target.startsWith(`${candidate}${path.sep}`)));
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** POSIX single-quote escaping for paths that may contain spaces or quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
