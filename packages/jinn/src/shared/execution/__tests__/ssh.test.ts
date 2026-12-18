import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRemoteEnv, mapPath } from "../ssh-runner.js";
import { isFileStatePath, mapSshText, remoteAttachmentPath, sshArgs, writeSshWrapper, type SshRunConfig } from "../ssh.js";

const config: SshRunConfig = {
  sessionId: "ssh-test",
  host: "build.example.com",
  user: "jinn",
  extraArgs: [],
  localWorkspace: "/home/local/project",
  remoteWorkspace: "/home/jinn/project",
  localHome: "/home/local",
  remoteHome: "/home/jinn",
  localJinnHome: "/home/local/.jinn",
  remoteJinnHome: "/home/jinn/.jinn",
  engineName: "claude",
  engineBin: "claude",
  statePaths: [".claude"],
  scratchPaths: [],
  attachments: ["/home/local/.jinn/uploads/a b.txt"],
};

describe("SSH wrapper", () => {
  it("refuses a remote workspace inside the remote instance home", () => {
    const wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-ssh-"));
    try {
      expect(() => writeSshWrapper({
        engineName: "claude",
        sessionId: "ssh-overlap",
        localWorkspace: path.join(wrapperDir, "project"),
        remoteWorkspace: "/home/jinn/.jinn/workspace",
        ssh: { host: "h", user: "jinn", homeRoot: "/home/jinn", workspaceRoot: "/home/jinn/.jinn/workspace" },
        network: { mode: "shared" },
        wrapperDir,
      })).toThrow(/remote home or instance home/);
    } finally {
      fs.rmSync(wrapperDir, { recursive: true, force: true });
    }
  });
});

describe("SSH path mapping", () => {
  it("maps workspace, instance home, and attachments into the remote namespace", () => {
    expect(mapPath(config, "/home/local/project/src/a.ts")).toBe("/home/jinn/project/src/a.ts");
    expect(mapPath(config, "/home/local/.jinn/tmp/mcp/x.json")).toBe("/home/jinn/.jinn/tmp/mcp/x.json");
    expect(mapPath(config, "/home/local/.jinn/skills/review/SKILL.md")).toBe("/home/jinn/.jinn/skills/review/SKILL.md");
    expect(mapPath(config, "/home/local/.claude/settings.json")).toBe("/home/jinn/.claude/settings.json");
    expect(mapPath(config, "/home/local/.jinn/uploads/a b.txt", undefined, new Map([
      ["/home/local/.jinn/uploads/a b.txt", "/home/jinn/.jinn/tmp/execution/attachments/a b.txt"],
    ]))).toBe("/home/jinn/.jinn/tmp/execution/attachments/a b.txt");
  });

  it("reverse-forwards every configured MCP port", () => {
    expect(sshArgs({ ...config, forwardPorts: [43123] }))
      .toContain("-R");
    expect(sshArgs({ ...config, forwardPorts: [43123] }).join(" "))
      .toContain("43123:127.0.0.1:43123");
  });

  it("distinguishes file-valued engine state from directories", () => {
    expect(isFileStatePath(".claude.json")).toBe(true);
    expect(isFileStatePath(".claude")).toBe(false);
  });

  it("rewrites host paths in a prompt to the remote namespace", () => {
    expect(mapSshText(config, "cwd /home/local/project, home /home/local/.jinn"))
      .toBe("cwd /home/jinn/project, home /home/jinn/.jinn");
  });

  it("keeps same-named attachments from different directories distinct", () => {
    const first = remoteAttachmentPath(config, "/home/local/a/report.pdf");
    const second = remoteAttachmentPath(config, "/home/local/b/report.pdf");
    expect(first).not.toBe(second);
    expect(first.endsWith("-report.pdf")).toBe(true);
  });

  it("rewrites the process environment instead of leaking host paths", () => {
    process.env.JINN_HOME = "/home/local/.jinn";
    process.env.CODEX_HOME = "/home/local/.jinn/tmp/codex-homes/s1";
    try {
      const env = buildRemoteEnv(config);
      expect(env.JINN_HOME).toBe("/home/jinn/.jinn");
      expect(env.CODEX_HOME).toBe("/home/jinn/.jinn/tmp/codex-homes/s1");
      expect(env.HOME).toBe("/home/jinn");
    } finally {
      delete process.env.CODEX_HOME;
    }
  });
});
