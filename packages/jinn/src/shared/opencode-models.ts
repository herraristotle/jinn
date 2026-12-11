import { spawn } from "node:child_process";
import type { ModelInfo } from "./types.js";
import { logger } from "./logger.js";

/**
 * OpenCode model discovery (`opencode models`). Each line is already a
 * `provider/model` selector; v2 prints no capability columns, so the registry
 * treats every entry as no-effort and lets OpenCode apply the selected model's
 * variant/thinking defaults.
 */
export function parseOpenCodeModels(output: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim();
    if (!line || line.includes(" ")) continue;
    if (!line.includes("/")) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    models.push({ id: line, label: line, supportsEffort: false, effortLevels: [] });
  }
  return models;
}

export async function discoverOpenCodeModels(bin: string): Promise<ModelInfo[]> {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((r) => { resolve = r; });
  let out = "";
  let done = false;
  const finish = (s: string) => {
    if (done) return;
    done = true;
    resolve(s);
  };
  try {
    const proc = spawn(bin, ["models"], { stdio: ["ignore", "pipe", "pipe"] });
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
      logger.warn(`opencode models failed: ${e.message}`);
      finish("");
    });
  } catch (e) {
    logger.warn(`opencode models spawn failed: ${e instanceof Error ? e.message : e}`);
    finish("");
  }
  return parseOpenCodeModels(await promise);
}
