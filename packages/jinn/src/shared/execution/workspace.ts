import fs from "node:fs";
import path from "node:path";
import { JINN_HOME } from "../paths.js";
import type { ExecutionConfig, WorkspaceStaging } from "./types.js";

export interface ResolvedWorkspace {
  root: string;
  staging: WorkspaceStaging;
}

/** Resolve and validate the workspace before an engine is spawned. */
export function resolveWorkspace(config: ExecutionConfig | undefined): ResolvedWorkspace {
  const root = path.resolve(config?.workspace?.root ?? JINN_HOME);
  const stat = statOrNull(root);
  if (!stat?.isDirectory()) {
    throw new Error(`execution.workspace.root is not a directory: ${root}`);
  }
  return { root, staging: config?.workspace?.staging ?? "in-place" };
}

/** Read-only instance material an engine expects beside its workspace. */
export const INSTANCE_STATIC_PATHS = ["CLAUDE.md", "AGENTS.md", "docs", "skills", "knowledge", "org"] as const;

/** A target that mounts or copies the workspace must never mount a filesystem
 * root: binding `/` read-write defeats the isolation boundary entirely. */
export function assertNotFilesystemRoot(root: string): void {
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) {
    throw new Error(`execution.workspace.root must not be the filesystem root (${resolved}).`);
  }
}

/**
 * Staging the live instance home would copy SQLite, WAL, sessions, connector
 * credentials, and MCP config while the gateway writes them. That is never a
 * valid workspace, so reject it before the first byte is copied.
 */
export function assertStageable(workspace: string): void {
  const root = path.resolve(workspace);
  const home = path.resolve(JINN_HOME);
  if (root === home || contains(root, home) || contains(home, root)) {
    throw new Error(
      `execution.workspace.staging "copy" cannot stage ${root}: it overlaps JINN_HOME (${home}). `
      + "Set execution.workspace.root to a project directory outside the instance home.",
    );
  }
}

/** Absolute containment check; `/a` does not contain `/ab`. */
export function contains(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function statOrNull(candidate: string): fs.Stats | null {
  try {
    return fs.statSync(candidate);
  } catch {
    return null;
  }
}
