/**
 * OMP (oh-my-pi, https://github.com/can1357/oh-my-pi) run headlessly. OMP is a
 * Pi fork and speaks the same JSON event stream, so turn/extraction/resume
 * machinery mirrors pi.ts.
 *
 * Invocation: `omp --model <provider/id> -p --mode json [--thinking <lvl>] \
 *   --session-id <uuid> --session-dir <dir>` with the prompt on stdin.
 *
 * Pi emits one JSON event per stdout line and exits when the run ends. The final
 * assistant answer is the last `text` block of the last assistant message in the
 * terminating `agent_end` event — reasoning models (e.g. Gemma 4) also emit
 * `thinking` blocks, which we skip. Errors surface as an assistant message with
 * `stopReason === "error"` and an `errorMessage`; we propagate that as
 * EngineResult.error rather than swallowing it.
 *
 * Resume: OMP stores sessions under `--session-dir`, keyed by `--session-id`,
 * which OMP requires to be a lowercase UUID. A Jinn session id is not one, so
 * a first turn derives a stable UUID from it; later runs receive OMP's own id
 * in EngineResult.sessionId and resume that verbatim.
 *
 * Provider/model: OMP selectors are `provider/id`; the whole selector goes to
 * `--model`. OMP resolves the provider from its own config, so Jinn never
 * assumes a backend.
 */
import { createHash } from "node:crypto";
import type { EngineRunOpts } from "../shared/types.js";
import { engineSkillArgs } from "../shared/skill-commands.js";
import type { PiMcpExtensionHandle } from "./pi-mcp.js";

/** Stable lowercase UUID for an OMP session derived from a Jinn session id. */
export function stableUuid(seed: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(seed)) return seed;
  const h = createHash("sha1").update(`jinn-omp:${seed}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.toString("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Compose the stdin prompt: system preamble on a first turn, attachments last. */
export function buildPrompt(opts: EngineRunOpts): string {
  let prompt = opts.prompt;
  if (opts.systemPrompt && !opts.resumeSessionId) {
    prompt = opts.systemPrompt + "\n\n---\n\n" + prompt;
  }
  if (opts.attachments?.length) {
    prompt += "\n\nAttached files:\n" + opts.attachments.map((a) => `- ${a}`).join("\n");
  }
  return prompt;
}

/**
 * Assemble OMP's argv. The prompt never rides along: OMP reads any
 * dash-leading token as an option and has no `--` separator to escape it, so
 * the prompt goes over stdin instead.
 */
export function buildArgs(
  opts: EngineRunOpts,
  ompSessionId: string,
  sessionDir: string,
  mcpExtension: PiMcpExtensionHandle,
): string[] {
  const args: string[] = [];
  // OMP accepts the registry's full `provider/id` selector; omitting --model
  // lets OMP use the provider/model from its own config.
  if (opts.model) args.push("--model", opts.model);
  args.push("-p", "--mode", "json");
  // Effort → Pi thinking level. Only reasoning-capable models ever carry an
  // effort level (the registry exposes effortLevels for those models only), so
  // passing it through verbatim is safe — mirrors codex/claude.
  if (opts.effortLevel && opts.effortLevel !== "default") {
    args.push("--thinking", opts.effortLevel);
  }
  args.push("--session-id", ompSessionId, "--session-dir", sessionDir);
  if (mcpExtension.attached) args.push("--extension", mcpExtension.extensionPath);
  args.push(...engineSkillArgs(opts.skillMount));
  if (opts.cliFlags?.length) args.push(...opts.cliFlags);
  return args;
}

/**
 * Extract the final assistant answer + any error from an `agent_end` messages[]
 * array. The answer is the last non-empty `text` content block across assistant
 * messages (reasoning `thinking` blocks are ignored).
 */
export function extractFromMessages(messages: unknown): { text: string; error: string | null } {
  let text = "";
  let error: string | null = null;
  if (!Array.isArray(messages)) return { text, error };

  for (const m of messages) {
    const msg = assistantMessage(m);
    if (!msg) continue;

    if (msg.stopReason === "error" && typeof msg.errorMessage === "string") {
      error = msg.errorMessage;
    }
    const t = lastTextBlock(msg.content);
    if (t) text = t; // last non-empty text block wins
  }
  return { text, error };
}

/** The assistant record extractFromMessages cares about, or null for anything
 *  that is not an assistant message. */
function assistantMessage(m: unknown): Record<string, unknown> | null {
  if (!m || typeof m !== "object") return null;
  const msg = m as Record<string, unknown>;
  return msg.role === "assistant" ? msg : null;
}

function lastTextBlock(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const t = (block as Record<string, unknown>).text;
      if (typeof t === "string" && t) text = t; // last non-empty text block wins
    }
  }
  return text;
}
