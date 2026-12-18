import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JINN_HOME } from "../../paths.js";
import { dockerLoopbackHost, renderDockerWrapper, rewriteDockerLoopbackUrl } from "../docker.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Docker Desktop loopback", () => {
  it("maps host loopback to host.docker.internal on macOS", () => {
    expect(dockerLoopbackHost("darwin")).toBe("host.docker.internal");
    expect(dockerLoopbackHost("linux")).toBeUndefined();
    expect(rewriteDockerLoopbackUrl("http://127.0.0.1:7777", "host.docker.internal"))
      .toBe("http://host.docker.internal:7777/");
  });
});

describe("renderDockerWrapper", () => {
  it("mounts the workspace at its host path and uses the image engine binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-docker-"));
    cleanups.push(root);
    const cwd = path.join(root, "workspace");
    fs.mkdirSync(cwd);
    const { script, engineBin } = renderDockerWrapper({
      engineName: "codex",
      sessionId: "docker-mounts-a",
      image: "ghcr.io/example/jinn-runtime:1",
      cwd,
      mountSource: cwd,
      network: { mode: "shared" },
      networkMode: "host",
      dockerPath: "/usr/bin/docker",
    });
    expect(engineBin).toBe("codex");
    expect(script).toContain("--mount");
    expect(script).toContain(`type=bind,source=${cwd},target=${cwd}`);
    expect(script).toContain("--network");
    expect(script).toContain("'host'");
    expect(script).toContain("'ghcr.io/example/jinn-runtime:1'");
    expect(script).toContain('"$@"');
    expect(script).not.toContain("--privileged");
    expect(script).toContain("--cap-drop=ALL");
    expect(script).toContain("--security-opt=no-new-privileges");
  });

  it("passes provider keys by name and never unrelated secrets", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-docker-"));
    cleanups.push(root);
    process.env.ANTHROPIC_API_KEY = "sk-test-secret";
    process.env.DATABASE_PASSWORD = "do-not-send";
    try {
      const { script } = renderDockerWrapper({
        engineName: "claude",
        sessionId: "docker-mounts-a",
        image: "image",
        cwd: root,
        mountSource: root,
        network: { mode: "shared" },
        dockerPath: "/usr/bin/docker",
      });
      expect(script).toContain("'ANTHROPIC_API_KEY'");
      expect(script).not.toContain("sk-test-secret");
      expect(script).not.toContain("DATABASE_PASSWORD");
      expect(script).not.toContain("do-not-send");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.DATABASE_PASSWORD;
    }
  });

  it("mounts only this session's scratch directories", () => {
    const dirs = [
      path.join(JINN_HOME, "tmp", "mcp", "docker-mounts-a"),
      path.join(JINN_HOME, "tmp", "mcp", "docker-mounts-b"),
      path.join(JINN_HOME, "tmp", "codex-homes", "docker-mounts-a"),
      path.join(JINN_HOME, "tmp", "codex-homes", "docker-mounts-b"),
    ];
    for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-docker-"));
    cleanups.push(root);
    try {
      const { script } = renderDockerWrapper({
        engineName: "codex",
        sessionId: "docker-mounts-a",
        image: "image",
        cwd: root,
        mountSource: root,
        network: { mode: "shared" },
        dockerPath: "/usr/bin/docker",
      });
      expect(script).toContain(path.join(JINN_HOME, "tmp", "mcp", "docker-mounts-a"));
      expect(script).toContain(path.join(JINN_HOME, "tmp", "codex-homes", "docker-mounts-a"));
      expect(script).not.toContain(path.join(JINN_HOME, "tmp", "mcp", "docker-mounts-b"));
      expect(script).not.toContain(path.join(JINN_HOME, "tmp", "codex-homes", "docker-mounts-b"));
    } finally {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disables networking when the policy denies it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-docker-"));
    cleanups.push(root);
    const { script } = renderDockerWrapper({
      engineName: "codex",
      sessionId: "docker-mounts-a",
      image: "image",
      cwd: root,
      mountSource: root,
      network: { mode: "deny" },
      dockerPath: "/usr/bin/docker",
    });
    expect(script).toContain("'none'");
  });
});
