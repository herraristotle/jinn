import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../paths.js";
import { ENGINE_BINARIES, sanitize } from "./bubblewrap.js";

export interface WorkspaceStage {
  /** Host directory the target mounts or copies. */
  path: string;
  /** Host workspace that receives the diff after a turn. */
  root: string;
}

/** Stable per-session stage, so a warm engine process keeps its files. */
export function ensureWorkspaceStage(sessionId: string, root: string): WorkspaceStage {
  const stage = path.join(JINN_HOME, "tmp", "execution", "workspaces", sanitize(sessionId));
  if (!fs.existsSync(stage)) {
    fs.mkdirSync(path.dirname(stage), { recursive: true, mode: 0o700 });
    // Copy beside the final path and rename, so a failed copy never leaves a
    // partial directory that a later turn would treat as the session workspace.
    const temp = `${stage}.${process.pid}.${Date.now()}.tmp`;
    try {
      copyTree(root, temp);
      fs.chmodSync(temp, 0o700);
      fs.renameSync(temp, stage);
    } catch (error) {
      fs.rmSync(temp, { recursive: true, force: true });
      throw error;
    }
  }
  return { path: stage, root };
}

/** Remove the stage and its generated wrappers when a session is deleted. */
export function removeExecutionStage(sessionId: string): void {
  const safe = sanitize(sessionId);
  fs.rmSync(path.join(JINN_HOME, "tmp", "execution", "workspaces", safe), { recursive: true, force: true });
  const bin = path.join(JINN_HOME, "tmp", "execution", "bin");
  if (!fs.existsSync(bin)) return;
  const owned = new Set(Object.keys(ENGINE_BINARIES).flatMap((engine) => [
    `${engine}-${safe}.sh`,
    `docker-${engine}-${safe}.sh`,
    `ssh-${engine}-${safe}.sh`,
    `ssh-${engine}-${safe}.json`,
  ]));
  for (const entry of fs.readdirSync(bin)) {
    if (owned.has(entry)) fs.rmSync(path.join(bin, entry), { force: true });
  }
}

/**
 * Apply the target's workspace back to the host. Files deleted in the target
 * are deleted on the host too; that is the contract of a staged workspace.
 * Symlinks are copied as links, never followed.
 */
export function syncWorkspaceBack(stage: WorkspaceStage): void {
  if (stage.path === stage.root) return;
  syncTree(stage.path, stage.root);
}

function copyTree(source: string, destination: string): void {
  fs.cpSync(source, destination, {
    recursive: true,
    dereference: false,
    preserveTimestamps: true,
  });
}

function syncTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  const sourceEntries = new Map<string, fs.Dirent>();
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) sourceEntries.set(entry.name, entry);
  for (const entry of fs.readdirSync(destination, { withFileTypes: true })) {
    if (!sourceEntries.has(entry.name)) {
      fs.rmSync(path.join(destination, entry.name), { recursive: true, force: true });
    }
  }
  for (const [name, entry] of sourceEntries) {
    syncEntry(path.join(source, name), path.join(destination, name), entry);
  }
}

function syncEntry(from: string, to: string, entry: fs.Dirent): void {
  if (entry.isDirectory()) syncDirectory(from, to);
  else if (entry.isSymbolicLink()) syncSymlink(from, to);
  else if (entry.isFile()) syncFile(from, to);
}

function syncDirectory(from: string, to: string): void {
  const existing = statOrNull(to);
  // lstat: a symlinked destination is replaced, never followed out of the
  // workspace on sync-back.
  if (existing && !existing.isDirectory()) fs.rmSync(to, { recursive: true, force: true });
  syncTree(from, to);
}

function syncSymlink(from: string, to: string): void {
  const target = fs.readlinkSync(from);
  const existing = statOrNull(to);
  if (existing?.isSymbolicLink() && fs.readlinkSync(to) === target) return;
  fs.rmSync(to, { recursive: true, force: true });
  fs.symlinkSync(target, to);
}

function syncFile(from: string, to: string): void {
  if (statOrNull(to)?.isFile() === false) fs.rmSync(to, { recursive: true, force: true });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, fs.statSync(from).mode);
}

function statOrNull(candidate: string): fs.Stats | null {
  try {
    return fs.lstatSync(candidate);
  } catch {
    return null;
  }
}
