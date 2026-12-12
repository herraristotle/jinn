import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderWrapper, shellQuote, writeSandboxWrapper } from "../execution-sandbox.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

describe("renderWrapper", () => {
  const base = {
    bwrapPath: "/usr/bin/bwrap",
    realBin: "/usr/local/bin/omp",
    cwd: "/home/user/.jinn",
    homeDir: "/home/user",
    writable: ["/home/user/.jinn", "/home/user/.claude"],
    readOnly: ["/usr/local/bin"],
    network: true,
  };

  it("hides the real home, binds only the allowlisted paths, and keeps the engine argv", () => {
    const script = renderWrapper(base);

    expect(script).toMatch(/'--tmpfs' \\\n\s+'\/'/);
    expect(script).toMatch(/'--ro-bind' \\\n\s+'\/usr' \\\n\s+'\/usr'/);
    expect(script).not.toMatch(/'--tmpfs' \\\n\s+'\/home'/);
    expect(script).toContain("'--bind'");
    expect(script).toContain("'/home/user/.jinn'");
    expect(script).toContain("'/home/user/.claude'");
    expect(script).toContain("'--dir'");
    expect(script).toContain("'/home/user'");
    expect(script).toMatch(/'--ro-bind' \\\n\s+'\/usr\/local\/bin' \\\n\s+'\/usr\/local\/bin'/);
    expect(script).toContain("'--chdir'");
    expect(script).toContain("'/usr/local/bin/omp'");
    expect(script).toContain('"$@"');
    expect(script).not.toContain(".ssh");
    expect(script).not.toContain("--unshare-net");
  });

  it("adds the network namespace only when the operator turns the network off", () => {
    expect(renderWrapper({ ...base, network: false })).toContain("'--unshare-net'");
  });

  it("quotes paths with spaces and single quotes without splitting the command", () => {
    expect(shellQuote("/tmp/a b")).toBe("'/tmp/a b'");
    expect(shellQuote("/tmp/it's")).toBe("'/tmp/it'\\''s'");
    expect(renderWrapper({ ...base, cwd: "/tmp/a b" })).toContain("'/tmp/a b'");
  });

  it("never lets a read-only bind mask the workspace", () => {
    const script = renderWrapper({ ...base, readOnly: ["/home/user/.jinn", "/home/user"] });
    expect(script).not.toMatch(/'--ro-bind' \\\n\s+'\/home\/user\/\.jinn'/);
    expect(script).not.toMatch(/'--ro-bind' \\\n\s+'\/home\/user'/);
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

describe.skipIf(!bwrapUsable)("writeSandboxWrapper", () => {
  it("runs the engine with the workspace and engine state, and hides the rest of home", () => {
    const dir = tempDir("jinn-sandbox-test-");
    const home = path.join(dir, "home");
    const workspace = path.join(home, ".jinn");
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "secret"), "host key");
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "engine state");
    fs.writeFileSync(path.join(workspace, "visible.txt"), "workspace");

    const wrapper = writeSandboxWrapper({
      engineName: "omp",
      bin: "/bin/sh",
      cwd: workspace,
      homeDir: home,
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