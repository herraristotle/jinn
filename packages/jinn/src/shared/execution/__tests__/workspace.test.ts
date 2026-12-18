import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JINN_HOME } from "../../paths.js";
import { assertNotFilesystemRoot, assertStageable } from "../workspace.js";
import { ensureWorkspaceStage, syncWorkspaceBack } from "../workspace-stage.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A stage is stable per session id, so a test must not reuse one across runs. */
function uniqueSession(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}`;
}

describe("staged workspaces", () => {
  it("copies a project outside JINN_HOME, applies edits, and removes deleted files", () => {
    const root = fs.mkdtempSync(path.join(path.dirname(JINN_HOME), "jinn-stage-"));
    cleanups.push(root);
    fs.writeFileSync(path.join(root, "keep.txt"), "before");
    fs.writeFileSync(path.join(root, "delete.txt"), "gone");
    assertStageable(root);

    const stage = ensureWorkspaceStage(uniqueSession("s1"), root);
    cleanups.push(stage.path);
    fs.writeFileSync(path.join(stage.path, "keep.txt"), "after");
    fs.writeFileSync(path.join(stage.path, "new.txt"), "new");
    fs.rmSync(path.join(stage.path, "delete.txt"));
    syncWorkspaceBack(stage);

    expect(fs.readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("after");
    expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(root, "delete.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("replaces a host symlink instead of syncing through it", () => {
    const root = fs.mkdtempSync(path.join(path.dirname(JINN_HOME), "jinn-stage-"));
    const outside = fs.mkdtempSync(path.join(path.dirname(JINN_HOME), "jinn-outside-"));
    cleanups.push(root, outside);
    fs.symlinkSync(outside, path.join(root, "linked"));

    const stage = ensureWorkspaceStage(uniqueSession("s-symlink"), root);
    cleanups.push(stage.path);
    // rmSync resolves a symlink to a directory and refuses it; unlinking is the
    // operation that replaces the staged link with a plain directory.
    fs.unlinkSync(path.join(stage.path, "linked"));
    fs.mkdirSync(path.join(stage.path, "linked"));
    fs.writeFileSync(path.join(stage.path, "linked", "file.txt"), "inside");
    syncWorkspaceBack(stage);

    expect(fs.lstatSync(path.join(root, "linked")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(root, "linked", "file.txt"), "utf8")).toBe("inside");
    expect(fs.existsSync(path.join(outside, "file.txt"))).toBe(false);
  });

  it("refuses a filesystem root as a target workspace", () => {
    expect(() => assertNotFilesystemRoot(path.parse(process.cwd()).root)).toThrow(/filesystem root/);
  });

  it("refuses to stage JINN_HOME or anything that overlaps it", () => {
    expect(() => assertStageable(JINN_HOME)).toThrow(/overlaps JINN_HOME/);
    expect(() => assertStageable(path.dirname(JINN_HOME))).toThrow(/overlaps JINN_HOME/);
  });
});
