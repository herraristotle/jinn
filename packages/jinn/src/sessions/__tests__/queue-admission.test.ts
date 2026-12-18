import { describe, it, expect } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

// SESSIONS_DB resolves from JINN_HOME when the registry module loads, so the
// env var must be set before those modules are imported — a static import at
// the top of this file would bind the real home directory instead.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-queue-admission-"));
process.env.JINN_HOME = tmp;

const dbModule = await import("../../shared/db.js");
dbModule.initDb();
const reg = await import("../registry.js");
const { SessionQueue } = await import("../queue.js");

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

describe("SessionQueue shutdown admission", () => {
  it("leaves an unclaimed queue row pending when admission is closed", async () => {
    const queue = new SessionQueue();
    const itemId = reg.enqueueQueueItem("session-admission", "slack:admission", "queued prompt");

    queue.closeAdmission();
    let ran = false;
    await queue.enqueue("slack:admission", async () => { ran = true; }, itemId);

    expect(ran).toBe(false);
    // Pending is the whole point: the next boot's recovery sweep re-dispatches
    // it. Flipped to completed it would read as a turn that ran and did nothing.
    expect(reg.getQueueItem(itemId)?.status).toBe("pending");
  });

  it("settles a row that claimed its turn before admission closed", async () => {
    const queue = new SessionQueue();
    const itemId = reg.enqueueQueueItem("session-admission", "slack:admission-2", "queued prompt");
    const running = gate();
    const started = gate();

    const enqueued = queue.enqueue("slack:admission-2", async () => {
      // The row flips to running before fn() runs, so by the time this runs
      // the turn owns the row and must settle it regardless of shutdown.
      expect(reg.getQueueItem(itemId)?.status).toBe("running");
      started.open();
      await running.promise;
    }, itemId);

    await started.promise;
    queue.closeAdmission();
    running.open();
    await enqueued;

    expect(reg.getQueueItem(itemId)?.status).toBe("completed");
  });
});
