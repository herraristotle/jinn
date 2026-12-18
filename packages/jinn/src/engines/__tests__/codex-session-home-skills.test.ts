import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareCodexSessionHome, buildCodexFreshArgs, buildCodexResumeArgs } from "../codex.js";
import type { ResolvedMcpConfig, EngineRunOpts } from "../../shared/types.js";

const CAPABILITY = "cap-SUPER-SECRET-do-not-leak-123";

/** A resolved-MCP payload with the builtin jinn server carrying a capability. */
function jinnResolvedWithCapability(capability = CAPABILITY): ResolvedMcpConfig {
  return {
    mcpServers: {
      jinn: {
        command: "/usr/bin/node",
        args: ["/abs/dist/src/mcp/server-entry.js"],
        env: {
          JINN_GATEWAY_URL: "http://127.0.0.1:7801",
          JINN_SESSION_ID: "sess-1",
          JINN_HOME: "/home/u/.jinn",
          JINN_SESSION_CAPABILITY: capability,
        },
      },
    },
  };
}

function baseOpts(over: Partial<EngineRunOpts> = {}): EngineRunOpts {
  return { sessionId: "sess-1", prompt: "hi", ...over } as EngineRunOpts;
}
describe("prepareCodexSessionHome — per-employee skill filtering", () => {
  let root: string;
  let realHome: string;
  let baseDir: string;
  let skillSource: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skills-test-"));
    realHome = path.join(root, "real-codex");
    baseDir = path.join(root, "session-homes");
    skillSource = path.join(root, "jinn-skills");
    fs.mkdirSync(path.join(realHome, "skills", "operator"), { recursive: true });
    fs.writeFileSync(path.join(realHome, "skills", "operator", "SKILL.md"), "operator skill\n");
    fs.mkdirSync(path.join(realHome, "skills", "hidden"), { recursive: true });
    fs.writeFileSync(path.join(realHome, "skills", "hidden", "SKILL.md"), "hidden jinn skill\n");
    for (const name of ["alpha", "beta"]) {
      fs.mkdirSync(path.join(skillSource, name), { recursive: true });
      fs.writeFileSync(path.join(skillSource, name, "SKILL.md"), `${name} skill\n`);
    }
    process.env.CODEX_HOME = realHome;
  });

  afterEach(() => {
    delete process.env.CODEX_HOME;
  });

  it("materializes only the selected Jinn skills and hides the rest", () => {
    const home = prepareCodexSessionHome(jinnResolvedWithCapability(), "sess-1", {
      baseDir,
      skillMount: { installed: ["alpha", "beta", "hidden"], selected: ["alpha"] },
      skillSourceDir: skillSource,
    })!;
    const skills = path.join(home.home, "skills");
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(skills, "alpha", "SKILL.md"), "utf8")).toContain("alpha skill");
    expect(fs.existsSync(path.join(skills, "beta"))).toBe(false);
    expect(fs.existsSync(path.join(skills, "hidden"))).toBe(false);
    // A skill the operator installed directly in ~/.codex is not Jinn's to hide.
    expect(fs.existsSync(path.join(skills, "operator", "SKILL.md"))).toBe(true);
  });

  it("treats an explicit empty list as none while preserving operator skills", () => {
    const home = prepareCodexSessionHome(jinnResolvedWithCapability(), "sess-1", {
      baseDir,
      skillMount: { installed: ["alpha", "beta"], selected: [] },
      skillSourceDir: skillSource,
    })!;
    const skills = path.join(home.home, "skills");
    expect(fs.existsSync(path.join(skills, "alpha"))).toBe(false);
    expect(fs.existsSync(path.join(skills, "beta"))).toBe(false);
    expect(fs.existsSync(path.join(skills, "operator", "SKILL.md"))).toBe(true);
  });

  it("creates a filtered overlay even when no builtin jinn MCP server is attached", () => {
    const home = prepareCodexSessionHome(undefined, "sess-1", {
      baseDir,
      skillMount: { installed: ["alpha"], selected: ["alpha"] },
      skillSourceDir: skillSource,
    })!;
    expect(fs.existsSync(path.join(home.home, "skills", "alpha", "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(home.home, "config.toml"), "utf8")).not.toContain("[mcp_servers.jinn]");
  });
});

describe("buildCodexFreshArgs / buildCodexResumeArgs — no --profile, no capability on argv", () => {
  it("fresh argv has no --profile and never leaks the capability", () => {
    const opts = baseOpts({ model: "gpt-5.5", resolvedMcp: jinnResolvedWithCapability() });
    const args = buildCodexFreshArgs(opts, "the prompt", /* homeActive */ true);
    expect(args).not.toContain("--profile");
    expect(args.join(" ")).not.toContain(CAPABILITY);
    // jinn server rides config.toml (home active) → NOT re-emitted on argv…
    expect(args.join(" ")).not.toContain("mcp_servers.jinn.command");
  });

  it("resume argv has no --profile, no -C, carries the resume id, and never leaks the capability", () => {
    const opts = baseOpts({
      model: "gpt-5.5",
      resumeSessionId: "thread-abc",
      resolvedMcp: jinnResolvedWithCapability(),
    });
    const args = buildCodexResumeArgs(opts, "the prompt", /* homeActive */ true);
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args).not.toContain("--profile");
    expect(args).not.toContain("-C"); // codex exec resume rejects -C
    expect(args).toContain("thread-abc");
    expect(args.join(" ")).not.toContain(CAPABILITY);
    expect(args.join(" ")).not.toContain("mcp_servers.jinn.command");
  });

  it("still emits third-party stdio servers on argv even when the jinn home is active", () => {
    const resolved: ResolvedMcpConfig = {
      mcpServers: {
        ...jinnResolvedWithCapability().mcpServers,
        search: { command: "npx", args: ["-y", "brave-search-mcp"] },
      },
    };
    const args = buildCodexFreshArgs(baseOpts({ resolvedMcp: resolved }), "p", true);
    expect(args.join(" ")).toContain('mcp_servers.search.command="npx"');
    expect(args.join(" ")).not.toContain("mcp_servers.jinn.command");
  });
});
