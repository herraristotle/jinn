import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FSWatcher } from "chokidar";
import { watchFile } from "../watcher.js";

const WAIT_MS = 10_000;
const POLL_MS = 25;

const dirs: string[] = [];
const watchers: FSWatcher[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-watcher-replace-"));
  dirs.push(dir);
  return dir;
}

function write(file: string, content: string): void {
  fs.writeFileSync(file, content);
}

/** A tmp+rename replacement, the shape a git revert leaves behind. */
function replace(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  write(tmp, content);
  fs.renameSync(tmp, file);
}

/** Real timers are deliberate: chokidar's awaitWriteFinish is driven by the
 *  platform clock, so fake timers would never advance its stability scan. */
async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for watcher event");
    await pause(POLL_MS);
  }
}

async function ready(watcher: FSWatcher): Promise<void> {
  await new Promise<void>((resolve) => watcher.once("ready", resolve));
}

/** Give a change the window to fire, then prove it did not. */
async function settle(): Promise<void> {
  await pause(1_000);
}

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((watcher) => watcher.close()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("watchFile", () => {
  it("keeps watching after two rapid replacements of the file", async () => {
    const dir = tempDir();
    const target = path.join(dir, "config.yaml");
    const sibling = path.join(dir, "other.yaml");
    write(target, "one\n");
    write(sibling, "sibling\n");

    let changes = 0;
    const watcher = watchFile(target, () => { changes += 1; });
    watchers.push(watcher);
    await ready(watcher);

    write(target, "two\n");
    await until(() => changes >= 1);

    // A writer that replaces the file twice within a few milliseconds beats a
    // single-file watch's inode re-arm on Linux; issue #152. On the old watcher
    // this pair left the watch deaf, so the in-place edit below never fires.
    replace(target, "three\n");
    // A millisecond is the width of chokidar's inode re-arm window; the second
    // rename must land inside it to reproduce the deaf watch.
    await pause(1);
    replace(target, "four\n");
    await until(() => changes >= 2);

    const beforeInPlace = changes;
    write(target, "five\n");
    await until(() => changes > beforeInPlace);

    const beforeSibling = changes;
    write(sibling, "sibling changed\n");
    await settle();
    expect(changes).toBe(beforeSibling);
  }, 20_000);
});
