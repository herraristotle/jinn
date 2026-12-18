import { expect, test } from "vitest";
import { SessionQueue } from "../queue.js";

/** Let queued chain tasks run to their slot check. Everything on this path is
 *  promise-based, so draining microtasks is enough — no wall-clock waits. */
async function flushChain(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("SessionQueue admits no more turns than the global ceiling", async () => {
  const queue = new SessionQueue({ maxConcurrent: 1, maxConcurrentPerEmployee: 1 });
  const started: string[] = [];
  const first = gate();
  const aStarted = gate();

  const a = queue.enqueue("slack:A", async () => {
    started.push("slack:A");
    aStarted.open();
    await first.promise;
  });
  const b = queue.enqueue("slack:B", async () => { started.push("slack:B"); });

  await aStarted.promise;
  await flushChain();
  // B's chain has run by now; the gate must have parked it before fn().
  expect(started).toEqual(["slack:A"]);

  first.open();
  await Promise.all([a, b]);
  expect(started).toEqual(["slack:A", "slack:B"]);
});

test("SessionQueue bounds one employee's turns across sessions", async () => {
  const queue = new SessionQueue({ maxConcurrent: 8, maxConcurrentPerEmployee: 1 });
  const started: string[] = [];
  const devFirst = gate();
  const devSecond = gate();
  const devAStarted = gate();
  const devBStarted = gate();

  const a = queue.enqueue("slack:A", async () => {
    started.push("dev-a");
    devAStarted.open();
    await devFirst.promise;
  }, undefined, undefined, "dev");
  const b = queue.enqueue("slack:B", async () => {
    started.push("dev-b");
    devBStarted.open();
    await devSecond.promise;
  }, undefined, undefined, "dev");
  const c = queue.enqueue("slack:C", async () => { started.push("ops-c"); }, undefined, undefined, "ops");

  await devAStarted.promise;
  await flushChain();
  // A second dev session waits even though the global ceiling has room; an
  // employee from another department is not blocked.
  expect(started).toEqual(["dev-a", "ops-c"]);

  devFirst.open();
  await devBStarted.promise;
  expect(started).toEqual(["dev-a", "ops-c", "dev-b"]);

  devSecond.open();
  await Promise.all([a, b, c]);
});

test("SessionQueue drops a turn cancelled while it waits for a slot", async () => {
  const queue = new SessionQueue({ maxConcurrent: 1, maxConcurrentPerEmployee: 1 });
  const first = gate();
  const aStarted = gate();
  let ranB = false;

  const a = queue.enqueue("slack:A", async () => {
    aStarted.open();
    await first.promise;
  });
  const b = queue.enqueue("slack:B", async () => { ranB = true; });

  await aStarted.promise;
  // B is parked at the gate now; clearQueue must wake it so it can bail out
  // instead of waiting for a slot that only frees when A finishes.
  await flushChain();
  queue.clearQueue("slack:B");

  first.open();
  await Promise.all([a, b]);
  expect(ranB).toBe(false);
});

test("SessionQueue claims no new turns after admission closes", async () => {
  const queue = new SessionQueue({ maxConcurrent: 4, maxConcurrentPerEmployee: 4 });
  const running = gate();
  const aStarted = gate();
  let started = 0;
  let ranAfterClose = false;

  const a = queue.enqueue("slack:A", async () => {
    started += 1;
    aStarted.open();
    await running.promise;
  });
  await aStarted.promise;

  queue.closeAdmission();
  const b = queue.enqueue("slack:B", async () => { ranAfterClose = true; });

  running.open();
  await Promise.all([a, b]);
  // The turn already running settles normally; the one enqueued after close
  // never runs, and its queue row stays pending for the next boot's sweep.
  expect(started).toBe(1);
  expect(ranAfterClose).toBe(false);
});
