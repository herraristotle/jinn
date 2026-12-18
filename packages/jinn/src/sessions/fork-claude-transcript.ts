/**
 * Claude transcript discovery behind interactive session forking: the project
 * directory key Claude Code derives from a cwd, and the polling that waits for
 * the new `.jsonl` a `--fork-session` spawn creates. Extracted from fork.ts so
 * the fork wiring stays a short list of engine-specific fork functions.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveClaudeConfigDir } from "../shared/home.js";

/**
 * Translate a cwd into the Claude project directory key. Claude Code slugifies
 * the cwd by replacing every non-alphanumeric character with "-" (so `~/.jinn`
 * → `…--jinn`, double-dash; spaces/underscores/unicode become "-" too). Must
 * match `findTranscriptForSession` in claude-interactive.ts — otherwise the
 * fork polls a non-existent directory and times out for any cwd containing a
 * dot (every COO/.jinn session).
 */
export function claudeProjectDir(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return path.join(resolveClaudeConfigDir(), "projects", key);
}

/** Async sleep — yields the event loop instead of busy-spinning. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * First fresh transcript id in `projectDir`, or `null` — an unreadable
 * directory just means the caller keeps polling.
 */
function newestForkTranscript(projectDir: string, sinceMs: number): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(projectDir);
  } catch { /* keep polling */ return null; }
  for (const name of names) {
    const fresh = freshTranscriptName(path.join(projectDir, name), name, sinceMs);
    if (fresh) return fresh;
  }
  return null;
}

/** `name` stripped of `.jsonl` when it is a fresh transcript, else `null`. */
function freshTranscriptName(full: string, name: string, sinceMs: number): string | null {
  if (!name.endsWith(".jsonl")) return null;
  let st: fs.Stats;
  try { st = fs.statSync(full); } catch { return null; }
  // Use birthtime if available, else mtime — either being after sinceMs
  // indicates a new transcript file created by the fork.
  const birth = st.birthtimeMs || 0;
  const mtime = st.mtimeMs || 0;
  if (birth < sinceMs && mtime < sinceMs) return null;
  // Heuristic safety: require the file is non-empty (Claude writes
  // at least the summary/init lines almost immediately).
  return st.size > 0 ? name.slice(0, ".jsonl".length * -1) : null;
}

/**
 * Poll a Claude project transcript directory for a new `.jsonl` file whose
 * mtime is after `sinceMs`. Returns the basename without `.jsonl` (the session
 * id) or `null` on timeout. Async polling with 250ms beats — never blocks the
 * gateway event loop (a chat duplicate would otherwise freeze all WS/HTTP/cron).
 */
export async function findNewJsonlSince(projectDir: string, sinceMs: number, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(projectDir)) {
      const found = newestForkTranscript(projectDir, sinceMs);
      if (found) return found;
    }
    await sleep(250);
  }
  return null;
}
