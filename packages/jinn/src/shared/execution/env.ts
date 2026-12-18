/**
 * The environment an engine needs, and nothing else.
 *
 * Remote and container targets inherit the gateway process environment. Passing
 * all of it would send connector tokens, database credentials, and unrelated
 * operator secrets to a host or image that only needs model auth. Provider
 * variables are matched by exact key or by the engine families that own a
 * prefix; everything else is supplied explicitly by the target.
 */
const EXACT_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "OPENCODE_CONFIG",
  "CLAUDE_CONFIG_DIR",
  "JINN_GATEWAY_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "OMP_API_KEY",
  "OPENCODE_API_KEY",
  "PI_API_KEY",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
] as const;

const PREFIXES = ["HERMES_", "OMP_", "OPENCODE_", "PI_"] as const;

export function engineEnvironmentNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys = new Set<string>();
  for (const key of EXACT_KEYS) if (env[key] !== undefined) keys.add(key);
  for (const key of Object.keys(env)) {
    if (PREFIXES.some((prefix) => key.startsWith(prefix))) keys.add(key);
  }
  return [...keys].sort();
}

export function engineEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of engineEnvironmentNames(env)) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}
