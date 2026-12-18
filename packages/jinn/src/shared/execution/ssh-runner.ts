/**
 * Host-side process for one SSH target. It stages the workspace and engine
 * state, uploads a private env/script pair, runs the engine over SSH, and pulls
 * the workspace back when the process exits.
 *
 * The script is executed as a file rather than in ssh argv so prompts and
 * transcript text never hit the remote command line (and its length limit).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { engineEnvironment } from "./env.js";
import { INSTANCE_STATIC_PATHS } from "./workspace.js";
import { mapSshPath, remoteAttachmentPath, remoteTarget, rsyncArgs, scratchPaths, sshArgs, type SshRunConfig } from "./ssh.js";
import { sanitize } from "./bubblewrap.js";

interface RemoteContext {
  remoteJinn: string;
  remoteRunDir: string;
  remoteEnv: string;
  remoteScript: string;
  remoteMcp: string | undefined;
  attachments: Map<string, string>;
}

export async function runSshTurn(config: SshRunConfig, args: string[]): Promise<number> {
  const context = remoteContext(config);
  await stageRemote(config, context);
  await writeRemoteTurn(config, context, args);
  try {
    return await runRemoteEngine(config, context);
  } finally {
    // The env file may contain provider credentials; remove it even when the
    // turn or its sync fails.
    const scratch = [context.remoteEnv, context.remoteScript, ...context.attachments.values()];
    await sshExec(config, `rm -f ${scratch.map(quote).join(" ")}`, true);
    if (context.remoteMcp) {
      await sshExec(config, `rm -rf ${quote(path.posix.dirname(context.remoteMcp))}`, true);
    }
  }
}

function remoteContext(config: SshRunConfig): RemoteContext {
  const remoteRunDir = path.posix.join(config.remoteJinnHome, "tmp", "execution", "run");
  return {
    remoteJinn: config.remoteJinnHome,
    remoteRunDir,
    remoteEnv: path.posix.join(remoteRunDir, "env"),
    remoteScript: path.posix.join(remoteRunDir, "turn.sh"),
    remoteMcp: config.mcpConfigPath
      ? path.posix.join(config.remoteJinnHome, "tmp", "mcp", sanitize(config.sessionId), path.basename(config.mcpConfigPath))
      : undefined,
    attachments: new Map(config.attachments.map((attachment) => [
      attachment,
      remoteAttachmentPath(config, attachment),
    ])),
  };
}

async function stageRemote(config: SshRunConfig, context: RemoteContext): Promise<void> {
  await sshExec(config, `mkdir -p ${quote(config.remoteWorkspace)} ${quote(context.remoteRunDir)} ${quote(path.posix.join(context.remoteJinn, "tmp", "mcp"))} ${quote(path.posix.join(context.remoteJinn, "tmp", "execution", "attachments"))}`);
  await rsync(config, withSlash(config.localWorkspace), `${remoteTarget(config)}:${withSlash(config.remoteWorkspace)}`);
  await stageState(config);
  await stageStaticInstance(config);
  await stageScratch(config);
  if (config.mcpConfigPath && context.remoteMcp) {
    await sshExec(config, `mkdir -p ${quote(path.posix.dirname(context.remoteMcp))}`);
    await rsync(config, config.mcpConfigPath, `${remoteTarget(config)}:${context.remoteMcp}`);
  }
  // The built-in MCP server falls back to gateway.json for the gateway bearer
  // when the engine gives it a clean env. It is 0600 on both sides.
  const localGateway = path.join(config.localJinnHome, "gateway.json");
  if (fs.existsSync(localGateway)) {
    await sshExec(config, `mkdir -p ${quote(config.remoteJinnHome)}`);
    await rsync(config, localGateway, `${remoteTarget(config)}:${path.posix.join(config.remoteJinnHome, "gateway.json")}`);
  }
  for (const [local, remote] of context.attachments) {
    await rsync(config, local, `${remoteTarget(config)}:${remote}`);
  }
}

async function stageState(config: SshRunConfig): Promise<void> {
  for (const relative of config.statePaths) {
    await pushPath(
      config,
      path.join(config.localHome, relative),
      path.posix.join(config.remoteHome, relative),
    );
  }
}

async function stageStaticInstance(config: SshRunConfig): Promise<void> {
  for (const relative of INSTANCE_STATIC_PATHS) {
    await pushPath(
      config,
      path.join(config.localJinnHome, relative),
      path.posix.join(config.remoteJinnHome, relative),
    );
  }
}

async function stageScratch(config: SshRunConfig): Promise<void> {
  const relativePaths = [
    ...scratchPaths(config.sessionId),
    `tmp/mcp/${sanitize(config.sessionId)}`,
    "tmp/settings",
  ];
  for (const relative of relativePaths) {
    await pushPath(
      config,
      path.join(config.localJinnHome, relative),
      path.posix.join(config.remoteJinnHome, relative),
    );
  }
}

async function pushPath(config: SshRunConfig, local: string, remote: string): Promise<void> {
  if (!fs.existsSync(local)) return;
  if (fs.statSync(local).isDirectory()) {
    await sshExec(config, `mkdir -p ${quote(remote)}`);
    await rsync(config, withSlash(local), `${remoteTarget(config)}:${withSlash(remote)}`);
    return;
  }
  await sshExec(config, `mkdir -p ${quote(path.posix.dirname(remote))}`);
  await rsync(config, local, `${remoteTarget(config)}:${remote}`);
}

async function writeRemoteTurn(config: SshRunConfig, context: RemoteContext, args: string[]): Promise<void> {
  const env = buildRemoteEnv(config);
  const mappedArgs = args.map((arg) => mapPath(config, arg, context.remoteMcp, context.attachments));
  const script = [
    "#!/bin/sh",
    "set -e",
    `set -a; . ${quote(context.remoteEnv)}; set +a`,
    `cd ${quote(config.remoteWorkspace)}`,
    `exec ${[config.engineBin, ...mappedArgs].map(quote).join(" ")}`,
    "",
  ].join("\n");
  await sshWrite(config, context.remoteEnv, `${Object.entries(env).map(([key, value]) => `export ${key}=${quote(value)}`).join("\n")}\n`, 0o600);
  await sshWrite(config, context.remoteScript, script, 0o700);
}

function runRemoteEngine(config: SshRunConfig, context: RemoteContext): Promise<number> {
  const ssh = spawn("ssh", [
    ...sshArgs(config),
    ...(process.stdin.isTTY && process.stdout.isTTY ? ["-tt"] : ["-T"]),
    remoteTarget(config),
    "--",
    `sh ${quote(context.remoteScript)}`,
  ], { stdio: "inherit", env: process.env });
  return waitForExit(ssh, "ssh");
}

function buildRemoteEnv(config: SshRunConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(engineEnvironment())) {
    env[key] = mapPath(config, value);
  }
  env.HOME = config.remoteHome;
  env.JINN_HOME = config.remoteJinnHome;
  if (config.proxyUrl) {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env[key] = config.proxyUrl;
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = env.NO_PROXY;
  }
  return env;
}

function mapPath(
  config: SshRunConfig,
  value: string,
  remoteMcp?: string,
  attachments?: Map<string, string>,
): string {
  if (attachments) {
    const exact = attachments.get(value);
    if (exact) return exact;
  }
  if (remoteMcp && value === config.mcpConfigPath) return remoteMcp;
  return mapSshPath(config, value);
}

function rsync(config: SshRunConfig, source: string, destination: string, allowMissing = false): Promise<number> {
  return spawnAndWait("rsync", [...rsyncArgs(config), source, destination], allowMissing);
}

function sshExec(config: SshRunConfig, command: string, allowMissing = false): Promise<number> {
  return spawnAndWait("ssh", [...sshArgs(config), "-T", remoteTarget(config), "--", command], allowMissing);
}

function sshWrite(config: SshRunConfig, remotePath: string, content: string, mode: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const command = `umask 077; cat > ${quote(remotePath)} && chmod ${mode.toString(8)} ${quote(remotePath)}`;
    const child = spawn("ssh", [...sshArgs(config), "-T", remoteTarget(config), "--", command], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(0);
      else reject(new Error(`ssh write ${remotePath} exited with ${code ?? "a signal"}`));
    });
    child.stdin.end(content);
  });
}

function spawnAndWait(command: string, args: string[], allowMissing: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env: process.env });
    child.on("error", (error) => {
      if (allowMissing) resolve(1);
      else reject(error);
    });
    child.on("exit", (code) => {
      if (code === 0 || allowMissing) resolve(code ?? 1);
      else reject(new Error(`${command} exited with ${code ?? "a signal"}`));
    });
  });
}

function waitForExit(child: ReturnType<typeof spawn>, label: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? (label === "ssh" ? 1 : 0)));
  });
}

function withSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function main(): Promise<void> {
  const [, , configPath, ...args] = process.argv;
  if (!configPath) {
    console.error("ssh-runner: missing config path");
    process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as SshRunConfig;
  const code = await runSshTurn(config, args);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    console.error(`ssh-runner: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

/** Re-exported for tests without spawning the CLI. */
export { buildRemoteEnv, mapPath };
