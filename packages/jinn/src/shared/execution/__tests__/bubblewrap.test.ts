import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderBubblewrapWrapper, writeBubblewrapWrapper } from "../bubblewrap.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

describe("renderBubblewrapWrapper", () => {
  const renderHome = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-bwrap-render-"));
  cleanups.push(renderHome);
  const renderWorkspace = path.join(renderHome, ".jinn");
  const renderState = path.join(renderHome, ".claude");
  fs.mkdirSync(renderWorkspace, { recursive: true });
  fs.mkdirSync(renderState, { recursive: true });
  const base = {
    engineName: "omp",
    sessionId: "s1",
    bin: "/bin/sh",
    cwd: renderWorkspace,
    homeDir: renderHome,
    network: { mode: "shared" as const },
    bwrapPath: "/usr/bin/bwrap",
    writablePaths: [renderWorkspace, renderState],
    readOnlyPaths: [renderWorkspace],
  };

  it("creates a tmpfs root, binds the workspace, and keeps the engine argv", () => {
    const { script } = renderBubblewrapWrapper(base);
    expect(script).toMatch(/'--tmpfs' \\\n\s+'\/'/);
    expect(script).toContain("'--bind'");
    expect(script).toContain(renderWorkspace);
    expect(script).toContain("'/bin/sh'");
    expect(script).toContain('"$@"');
    expect(script).not.toContain("--unshare-net");
  });

  it("denies the network with a namespace and allowlists through the proxy", () => {
    expect(renderBubblewrapWrapper({ ...base, network: { mode: "deny" } }).script).toContain("'--unshare-net'");
    const allow = renderBubblewrapWrapper({
      ...base,
      network: { mode: "allowlist", allow: ["api.example.com"] },
      proxyUrl: "http://127.0.0.1:3128",
    }).script;
    expect(allow).toContain("export HTTP_PROXY='http://127.0.0.1:3128'");
    expect(allow).not.toContain("--unshare-net");
  });

  it("requires a proxy URL for allowlist mode", () => {
    expect(() => renderBubblewrapWrapper({ ...base, network: { mode: "allowlist", allow: ["x.test"] } }))
      .toThrow(/proxy URL/);
  });
});

const bwrapUsable = (() => {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/bin/true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!bwrapUsable)("writeBubblewrapWrapper", () => {
  it("runs with workspace and engine state, and hides the rest of home", () => {
    const dir = tempDir("jinn-bwrap-test-");
    const home = path.join(dir, "home");
    const workspace = path.join(home, ".jinn");
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "secret"), "host key");
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "engine state");
    fs.writeFileSync(path.join(workspace, "visible.txt"), "workspace");

    const wrapper = writeBubblewrapWrapper({
      engineName: "omp",
      sessionId: "s1",
      bin: "/bin/sh",
      cwd: workspace,
      homeDir: home,
      network: { mode: "shared" },
      wrapperDir: path.join(dir, "wrappers"),
      bwrapPath: "/usr/bin/bwrap",
    });
    const output = execFileSync(wrapper, ["-c", `
      cat "${workspace}/visible.txt"
      cat "${home}/.claude/settings.json"
      if [ -e "${home}/.ssh/secret" ]; then echo LEAKED; else echo HIDDEN; fi
      echo writable > "${workspace}/written.txt"
    `], { encoding: "utf8", env: { ...process.env, HOME: home } });

    expect(output).toContain("workspace");
    expect(output).toContain("engine state");
    expect(output).toContain("HIDDEN");
    expect(output).not.toContain("LEAKED");
    expect(fs.readFileSync(path.join(workspace, "written.txt"), "utf8").trim()).toBe("writable");
  });
});
