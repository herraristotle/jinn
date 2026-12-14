import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withInitLock } from "../init-lock.js";

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "jinn-init-lock-"));
  lockPath = path.join(dir, "registry.db.init.lock");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("withInitLock", () => {
  it("runs the callback under an owned lock and removes it afterwards", () => {
    const result = withInitLock(lockPath, () => {
      const [pid] = readFileSync(lockPath, "utf8").split(/\s+/);
      expect(Number(pid)).toBe(process.pid);
      return 42;
    });

    expect(result).toBe(42);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("releases the lock when the callback throws", () => {
    expect(() => withInitLock(lockPath, () => { throw new Error("migration failed"); })).toThrow("migration failed");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims a lock left by a process that died mid-migration", () => {
    // A killed worker leaves its pid in the file; the next boot must not wait
    // out the stale bound (or wedge) on a pid that no longer exists.
    writeFileSync(lockPath, `2147483646 ${Date.now()}`);

    const ran = withInitLock(lockPath, () => true, { waitMs: 500 });

    expect(ran).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims a lock older than the stale bound even when its pid is alive", () => {
    writeFileSync(lockPath, `${process.pid} ${Date.now() - 60_000}`);

    expect(withInitLock(lockPath, () => "ok", { waitMs: 500, staleMs: 1_000 })).toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not steal a fresh lock held by a live process; it times out with the path", () => {
    writeFileSync(lockPath, `${process.pid} ${Date.now()}`);

    expect(() => withInitLock(lockPath, () => "never", { waitMs: 40 })).toThrow(
      /Timed out after .*waiting for another process to initialize the session database.*init\.lock/,
    );
    expect(existsSync(lockPath)).toBe(true);
  });

  it("reclaims an unreadable lock only after it is old enough", () => {
    writeFileSync(lockPath, "not a pid");
    const now = Date.now();
    const old = new Date(now - 60_000);
    utimesSync(lockPath, old, old);

    expect(withInitLock(lockPath, () => "ok", { waitMs: 500, staleMs: 1_000 })).toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("leaves a lock another process has taken over alone", () => {
    withInitLock(lockPath, () => {
      // A reclaimer handed the lock to a new owner while this callback ran.
      writeFileSync(lockPath, `${process.pid + 1} ${Date.now()}`);
    });

    expect(existsSync(lockPath)).toBe(true);
  });
});
