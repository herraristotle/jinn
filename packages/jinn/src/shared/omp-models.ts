import { spawn } from "node:child_process";
import type { ModelInfo } from "./types.js";
import { logger } from "./logger.js";

/**
 * OMP model discovery (`omp models --json`).
 *
 * OMP owns provider resolution and authentication, so unlike Pi discovery we do
 * not filter to user-defined providers: every chat model OMP reports is one a
 * Jinn session can select by passing `provider/id` to `--model`. The selector in
 * OMP's payload is already in that form.
 *
 * The command may refresh a stale catalog before answering, so the timeout is
 * generous; failure degrades to the configured/synthesized registry entry.
 */
export function parseOmpModels(output: string): ModelInfo[] {
  let payload: unknown;
  try {
    payload = JSON.parse(output);
  } catch {
    return [];
  }
  const models = payload && typeof payload === "object" ? (payload as Record<string, unknown>).models : undefined;
  if (!Array.isArray(models)) return [];

  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const model = parseModelRecord(raw);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

/** The selector a session passes to `--model`: the payload's own selector when
 *  present, else `provider/id`, else the bare id. */
function modelSelector(m: Record<string, unknown>): string {
  const provider = typeof m.provider === "string" ? m.provider : "";
  const id = typeof m.id === "string" ? m.id : "";
  if (typeof m.selector === "string" && m.selector) return m.selector;
  return provider && id ? `${provider}/${id}` : id;
}

/** Thinking levels worth exposing; a non-string entry is payload noise. */
function thinkingLevels(m: Record<string, unknown>): string[] {
  if (!Array.isArray(m.thinking)) return [];
  return m.thinking.filter((level): level is string => typeof level === "string" && level.length > 0);
}

/** Normalize one payload record; null when it is not a selectable chat model. */
function parseModelRecord(raw: unknown): ModelInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.kind !== undefined && m.kind !== "chat") return null;
  const selector = modelSelector(m);
  if (!selector) return null;
  const thinking = thinkingLevels(m);
  const contextWindow = typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : undefined;
  return {
    id: selector,
    label: selector,
    supportsEffort: thinking.length > 0,
    effortLevels: thinking,
    ...(contextWindow ? { contextWindow } : {}),
  };
}

export async function discoverOmpModels(bin: string): Promise<ModelInfo[]> {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((r) => { resolve = r; });
  let out = "";
  let done = false;
  const finish = (s: string) => {
    if (done) return;
    done = true;
    resolve(s);
  };
  {
    try {
      const proc = spawn(bin, ["models", "--json"], { stdio: ["ignore", "pipe", "pipe"] });
      proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
      let killTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }, 1000);
        finish(out);
      }, 20000);
      proc.on("close", () => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        finish(out);
      });
      proc.on("error", (e) => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        logger.warn(`omp models --json failed: ${e.message}`);
        finish("");
      });
    } catch (e) {
      logger.warn(`omp models --json spawn failed: ${e instanceof Error ? e.message : e}`);
      finish("");
    }
  }
  return parseOmpModels(await promise);
}
