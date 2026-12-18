import fs from "node:fs";
import path from "node:path";
import { SKILLS_DIR } from "./paths.js";
import type { EngineSkillMount } from "./types.js";

/** Names of installed jinn skills (directories under ~/.jinn/skills).
 *  Read fresh per call — one cheap readdir, never a hot path. Skills are added
 *  and removed while the gateway runs, so a cached set would answer for a
 *  workspace that no longer exists. */
export function installedSkillNames(): Set<string> {
  try {
    return new Set(
      fs
        .readdirSync(SKILLS_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
  } catch {
    return new Set();
  }
}

/** Resolve an employee's explicit skill list into the turn's mount contract.
 *
 *  `undefined` leaves native discovery alone. An explicit list (including [])
 *  is authoritative: only installed names can be mounted, and `installed`
 *  carries the full set so engines that hide skills can turn the rest off. */
export function resolveEngineSkillMount(
  skills: string[] | undefined,
  installed: ReadonlySet<string> = installedSkillNames(),
): EngineSkillMount | undefined {
  if (!skills) return undefined;
  const mounted = new Set(skills.filter((name) => installed.has(name)));
  return {
    installed: [...installed].sort(),
    selected: [...mounted].sort(),
  };
}

/** Engines that take skill directories on argv (Pi and its OMP fork) load
 *  selected skills explicitly and disable discovery, so an unselected Jinn
 *  skill cannot leak in through `~/.jinn/.claude/skills`. The absolute JINN_HOME
 *  path is the same one local, bwrap, and container targets expose; remote SSH
 *  targets with a separate namespace are not covered yet. */
export function engineSkillArgs(mount: EngineSkillMount | undefined): string[] {
  if (!mount) return [];
  const args = ["--no-skills"];
  for (const name of mount.selected) args.push("--skill", path.join(SKILLS_DIR, name));
  return args;
}

/** Claude hides skills by name through its `skillOverrides` setting; `off`
 *  removes an entry from both the model listing and the `/` menu. */
export function claudeSkillOverrides(mount: EngineSkillMount | undefined): Record<string, "off"> | undefined {
  const hidden = hiddenSkillNames(mount);
  if (hidden.length === 0) return undefined;
  return Object.fromEntries(hidden.map((name) => [name, "off" as const]));
}

/** Skill IDs to deny for OpenCode. OpenCode matches rules in order and the last
 *  match wins, so the generated config appends these after the operator's. */
export function hiddenSkillNames(mount: EngineSkillMount | undefined): string[] {
  if (!mount) return [];
  const visible = new Set(mount.selected);
  return mount.installed.filter((name) => !visible.has(name));
}

/** Decide how a user message must be fed into an engine's TUI.
 *
 *  A leading `@` (mention) or `!` (bash-mode) always gets a space prepended so
 *  the TUI treats it as literal text instead of swallowing the turn.
 *
 *  A leading `/` is space-prepended ONLY when its first token names an installed
 *  jinn skill (so the model reads it and invokes the skill). Any other
 *  `/command` is passed through raw, letting engine-native commands like
 *  `/compact`, `/clear`, `/model` actually fire. */
export function neutralizeForPaste(text: string): string {
  if (/^[@!]/.test(text)) return " " + text;
  if (text.startsWith("/")) {
    const cmd = text.slice(1).split(/\s/, 1)[0];
    return installedSkillNames().has(cmd) ? " " + text : text;
  }
  return text;
}
