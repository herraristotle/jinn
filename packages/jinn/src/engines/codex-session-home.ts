/**
 * Codex per-session CODEX_HOME overlay linking: the shared home's directories
 * and cache files are symlinked into each session home (with a copy fallback
 * where symlinks are unavailable), and the employee's selected Jinn skills are
 * materialized while operator skills keep their native visibility. Split from
 * codex.ts so overlay plumbing is separate from the engine's turn machinery.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "../shared/logger.js";
import { CODEX_HOMES_DIR } from "../shared/paths.js";
import type { EngineSkillMount } from "../shared/types.js";

function pathIsInsideOrEqual(child: string, parent: string): boolean {
  const childPath = path.resolve(child);
  const parentPath = path.resolve(parent);
  const relative = path.relative(parentPath, childPath);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The operator's real codex home — source of `auth.json` + base `config.toml`. */
export function realCodexHome(codexHomesBaseDir: string = CODEX_HOMES_DIR): string {
  const envHome = process.env.CODEX_HOME?.trim();
  if (envHome && !pathIsInsideOrEqual(envHome, codexHomesBaseDir)) return envHome;
  return path.join(os.homedir(), ".codex");
}

// Codex normally lets all concurrent CLI processes share these directories in
// ~/.codex. Keeping private copies inside every Jinn session home only multiplies
// remote plugin checkouts and caches; none of them is required to locate or
// resume a session thread. Session rollouts and SQLite state remain private.
export const SHARED_CODEX_HOME_DIRS = ["plugins", "cache", "skills", "vendor_imports", ".tmp"] as const;

// Same idea, for shared assets that are FILES. They cannot ride
// SHARED_CODEX_HOME_DIRS: that path mkdir's its target, which would plant a bogus
// directory of this name inside the operator's real codex home.
export const SHARED_CODEX_HOME_FILES = ["models_cache.json"] as const;

export function linkSharedCodexHomeDirs(sessionHome: string, realHome: string, skip: ReadonlySet<string> = new Set()): void {
  for (const name of SHARED_CODEX_HOME_DIRS) {
    if (skip.has(name)) continue;
    const shared = path.join(realHome, name);
    const link = path.join(sessionHome, name);
    try {
      fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
      let alreadyLinked = false;
      try {
        const stat = fs.lstatSync(link);
        alreadyLinked =
          stat.isSymbolicLink() &&
          path.resolve(path.dirname(link), fs.readlinkSync(link)) === path.resolve(shared);
      } catch { /* missing link — create it below */ }
      if (alreadyLinked) continue;

      // Safe for legacy overlays: rmSync removes a symlink itself rather than
      // following it, and this runs before the session's next Codex process starts.
      fs.rmSync(link, { recursive: true, force: true });
      fs.symlinkSync(shared, link, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      logger.warn(`Codex per-session home: could not share ${name} (${err instanceof Error ? err.message : err})`);
    }
  }
}

export function linkSharedCodexHomeFiles(sessionHome: string, realHome: string): void {
  for (const name of SHARED_CODEX_HOME_FILES) {
    const shared = path.join(realHome, name);
    const link = path.join(sessionHome, name);
    try {
      // Never create the target: codex writes these caches itself, and an empty
      // placeholder would be worse than no link at all.
      if (!fs.existsSync(shared)) continue;
      let alreadyLinked = false;
      try {
        const stat = fs.lstatSync(link);
        alreadyLinked =
          stat.isSymbolicLink() &&
          path.resolve(path.dirname(link), fs.readlinkSync(link)) === path.resolve(shared);
      } catch { /* missing link — create it below */ }
      if (alreadyLinked) continue;

      fs.rmSync(link, { recursive: true, force: true });
      fs.symlinkSync(shared, link);
    } catch (err) {
      logger.warn(`Codex per-session home: could not share ${name} (${err instanceof Error ? err.message : err})`);
    }
  }
}

/** Share one non-Jinn Codex skill without copying its contents when the host
 *  allows symlinks; Windows without Developer Mode falls back to a copy. */
function linkOrCopyCodexSkill(source: string, target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
  try {
    const isDirectory = fs.statSync(source).isDirectory();
    fs.symlinkSync(source, target, isDirectory ? (process.platform === "win32" ? "junction" : "dir") : "file");
  } catch {
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(source, target, { recursive: true, dereference: true, force: true });
  }
}

/**
 * Codex discovers skills under `$CODEX_HOME/skills`, so a narrowed employee
 * list can be enforced by materializing only the selected Jinn skills there.
 * The directory is rebuilt every turn so an employee skill change or an
 * uninstall cannot leave stale entries behind.
 */
export function materializeCodexSkills(
  sessionHome: string,
  realHome: string,
  mount: EngineSkillMount,
  skillSourceDir: string,
): void {
  const targetRoot = path.join(sessionHome, "skills");
  fs.rmSync(targetRoot, { recursive: true, force: true });
  fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });

  const installed = new Set(mount.installed);
  linkOperatorSkills(path.join(realHome, "skills"), targetRoot, installed);
  materializeSelectedSkills(targetRoot, mount, skillSourceDir, installed);
}

/** Operator-owned Codex skills keep their native visibility: only names Jinn
 *  installed are filtered. */
function linkOperatorSkills(realSkills: string, targetRoot: string, installed: ReadonlySet<string>): void {
  let realEntries: fs.Dirent[] = [];
  try {
    realEntries = fs.readdirSync(realSkills, { withFileTypes: true });
  } catch { /* no operator skills — fine */ }

  for (const entry of realEntries) {
    if (installed.has(entry.name)) continue;
    const source = path.join(realSkills, entry.name);
    try {
      linkOrCopyCodexSkill(source, path.join(targetRoot, entry.name));
    } catch (err) {
      logger.warn(`Codex per-session home: could not share operator skill ${entry.name} (${err instanceof Error ? err.message : err})`);
    }
  }
}

function materializeSelectedSkills(
  targetRoot: string,
  mount: EngineSkillMount,
  skillSourceDir: string,
  installed: ReadonlySet<string>,
): void {
  for (const name of mount.selected) {
    // The mount is normally filtered against readdir entries, but this helper is
    // also exported through prepareCodexSessionHome's test seam. Never let a
    // caller turn a skill name into a path escape.
    if (!installed.has(name) || !name || name === "." || name === ".." || /[\\/]/.test(name)) continue;
    const source = path.join(skillSourceDir, name);
    if (!fs.existsSync(source)) continue;
    try {
      fs.cpSync(source, path.join(targetRoot, name), { recursive: true, dereference: true, force: true });
    } catch (err) {
      logger.warn(`Codex per-session home: could not materialize skill ${name} (${err instanceof Error ? err.message : err})`);
    }
  }
}
