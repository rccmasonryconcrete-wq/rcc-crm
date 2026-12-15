import { describe, it, expect, vi, beforeEach } from "vitest";

// Replace the real `node:worker_threads.Worker` with an in-process fake so the
// test exercises ONLY the bounded-concurrency / pool logic in `runInWorker.ts`,
// without paying the cost (or flake) of spawning real V8 isolates. The fake
// supports a small payload protocol (per job, sent inside the `{ id, payload }`
// envelope that `runInWorker` now uses):
//   { delayMs?: number, value?: unknown }    -> resolves to `value` after delay
//   { fail: true, message?: string }         -> emits a worker-failure response
//   { crash: true }                          -> emits a worker `error` event
//   { exit: true, code?: number }            -> emits an `exit` event with no
//                                                preceding `message` (simulates
//                                                a worker that died early)
//
// A spy counter (`spawnCount`) tracks how many times the constructor runs so
// tests can assert that the pool is reusing workers across calls.
const spawnCount = { value: 0 };

vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");

  type Payload = {
    delayMs?: number;
    value?: unknown;
    fail?: boolean;
    message?: string;
    crash?: boolean;
    exit?: boolean;
    code?: number;
  };

  interface Envelope {
    id: number;
    payload: Payload;
  }

  class FakeWorker extends EventEmitter {
    private alive = true;
    constructor() {
      super();
      spawnCount.value++;
    }
    postMessage(envelope: Envelope): void {
      if (!this.alive) {
        // Simulate node's behavior: posting to a terminated worker throws.
        throw new Error("Worker has been terminated");
      }
      const { id, payload } = envelope;
      const delay = payload?.delayMs ?? 0;
      setTimeout(() => {
        if (!this.alive) return;
        if (payload?.crash) {
          this.emit("error", new Error(payload.message ?? "boom"));
          return;
        }
        if (payload?.exit) {
          this.alive = false;
          this.emit("exit", payload.code ?? 1);
          return;
        }
        if (payload?.fail) {
          this.emit("message", {
            id,
            ok: false,
            error: payload.message ?? "worker-failed",
          });
        } else {
          this.emit("message", { id, ok: true, result: payload?.value ?? null });
        }
      }, delay);
    }
    ref(): void {}
    unref(): void {}
    async terminate(): Promise<number> {
      this.alive = false;
      this.emit("exit", 0);
      return 0;
    }
  }

  return { Worker: FakeWorker };
});

import { runInWorker, __testing } from "../runInWorker";

describe("runInWorker bounded concurrency + pooling", () => {
  beforeEach(async () => {
    // Each test must start from a clean limiter and an empty pool. Reset
    // the pool first so terminated workers don't leak across cases, then
    // assert that the slot semaphore is also clean. If any of these fire
    // it means a previous test leaked an unresolved worker promise.
    await __testing.resetPool();
    spawnCount.value = 0;
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
    expect(__testing.getMaxConcurrentWorkers()).toBe(2);
    expect(__testing.getTotalWorkerCount()).toBe(0);
  });

  it("caps in-flight workers at the configured limit and queues the overflow", async () => {
    // Issue 4 jobs back-to-back. The limiter should immediately admit the
    // first 2 and force the remaining 2 onto the waiter queue.
    const promises = [
      runInWorker("noop", { delayMs: 40, value: "a" }),
      runInWorker("noop", { delayMs: 40, value: "b" }),
      runInWorker("noop", { delayMs: 40, value: "c" }),
      runInWorker("noop", { delayMs: 40, value: "d" }),
    ];

    // Synchronously, before any setTimeout callbacks fire, the first two
    // calls should have grabbed slots and the last two should be queued.
    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(2);

    const results = await Promise.all(promises);
    expect(results).toEqual(["a", "b", "c", "d"]);

    // After every job settles, all slots and waiters must be released.
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("does not start queued jobs until an earlier worker completes", async () => {
    // J0 holds a slot for a long time. J1 finishes quickly and frees its slot
    // for J2. Until J1 frees its slot, J2 must remain queued.
    const j0 = runInWorker("noop", { delayMs: 200, value: 0 });
    const j1 = runInWorker("noop", { delayMs: 30, value: 1 });
    const j2 = runInWorker("noop", { delayMs: 30, value: 2 });

    // J0 and J1 occupy both slots; J2 is queued.
    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(1);

    // Wait for J1 to finish — that should hand its slot off to J2.
    await j1;

    // J0 is still running, and J2 should now occupy J1's freed slot.
    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(0);

    await Promise.all([j0, j2]);
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("drains the waiter queue in FIFO order", async () => {
    // J0 holds one slot for the entire test. J1 finishes quickly and the
    // freed slot gets handed to the waiters one at a time, in the order
    // they were enqueued (Q0 -> Q1 -> Q2). Because each queued job has the
    // same short delay and runs serially in that single slot, the resolution
    // order proves the waiter queue drains FIFO.
    const finishOrder: string[] = [];
    const track = <T>(label: string, p: Promise<T>): Promise<T> =>
      p.then((v) => {
        finishOrder.push(label);
        return v;
      });

    const longHold = track(
      "long-hold",
      runInWorker<string>("noop", { delayMs: 500, value: "long-hold" }),
    );
    const opener = track(
      "opener",
      runInWorker<string>("noop", { delayMs: 20, value: "opener" }),
    );
    const q0 = track(
      "q0",
      runInWorker<string>("noop", { delayMs: 20, value: "q0" }),
    );
    const q1 = track(
      "q1",
      runInWorker<string>("noop", { delayMs: 20, value: "q1" }),
    );
    const q2 = track(
      "q2",
      runInWorker<string>("noop", { delayMs: 20, value: "q2" }),
    );

    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(3);

    await Promise.all([longHold, opener, q0, q1, q2]);

    // `opener` finishes first (short delay, started immediately). Then the
    // single freed slot is reused serially by q0, q1, q2 in enqueue order.
    // `long-hold` is the very last to finish.
    expect(finishOrder).toEqual(["opener", "q0", "q1", "q2", "long-hold"]);
  });

  it("propagates worker failure responses as rejected promises", async () => {
    await expect(
      runInWorker("noop", { fail: true, message: "kaboom" }),
    ).rejects.toThrow("kaboom");

    // The slot must be released even though the worker reported failure.
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("propagates worker `error` events as rejected promises", async () => {
    await expect(
      runInWorker("noop", { crash: true, message: "exploded" }),
    ).rejects.toThrow("exploded");

    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("rejects when the worker exits before posting a result", async () => {
    await expect(
      runInWorker("noop", { exit: true, code: 7 }),
    ).rejects.toThrow(/exited with code 7/);

    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("releases the slot for a queued job even when the active job rejects", async () => {
    // A failing active job must still free its slot so the next waiter runs.
    const failing = runInWorker("noop", {
      delayMs: 20,
      fail: true,
      message: "first-failed",
    });
    const holder = runInWorker("noop", { delayMs: 200, value: "holder" });
    const queued = runInWorker("noop", { delayMs: 20, value: "queued" });

    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(1);

    await expect(failing).rejects.toThrow("first-failed");

    // The queued job should now be running in the freed slot.
    expect(__testing.getActiveCount()).toBe(2);
    expect(__testing.getWaiterCount()).toBe(0);

    await expect(queued).resolves.toBe("queued");
    await expect(holder).resolves.toBe("holder");
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getWaiterCount()).toBe(0);
  });

  it("reuses a single worker across many sequential calls of the same script", async () => {
    // The whole point of the pool: a sequence of sequential calls to the
    // same worker script must spin up exactly one underlying Worker and
    // hand it back to the idle pool between calls.
    expect(spawnCount.value).toBe(0);
    const r1 = await runInWorker<string>("noop", { delayMs: 5, value: "one" });
    expect(r1).toBe("one");
    expect(spawnCount.value).toBe(1);
    expect(__testing.getIdleWorkerCount("noop")).toBe(1);
    expect(__testing.getTotalWorkerCount()).toBe(1);

    const r2 = await runInWorker<string>("noop", { delayMs: 5, value: "two" });
    expect(r2).toBe("two");
    expect(spawnCount.value).toBe(1);
    expect(__testing.getTotalWorkerCount()).toBe(1);

    const r3 = await runInWorker<string>("noop", { delayMs: 5, value: "three" });
    expect(r3).toBe("three");
    expect(spawnCount.value).toBe(1);
    expect(__testing.getTotalWorkerCount()).toBe(1);
  });

  it("warms up to the concurrency cap and then reuses both workers", async () => {
    // Two simultaneous jobs force two distinct workers to spawn. After both
    // finish, both workers stay in the idle pool. A subsequent burst of two
    // jobs should reuse them — no fresh spawns.
    await Promise.all([
      runInWorker("noop", { delayMs: 20, value: "a" }),
      runInWorker("noop", { delayMs: 20, value: "b" }),
    ]);
    expect(spawnCount.value).toBe(2);
    expect(__testing.getIdleWorkerCount("noop")).toBe(2);
    expect(__testing.getTotalWorkerCount()).toBe(2);

    await Promise.all([
      runInWorker("noop", { delayMs: 20, value: "c" }),
      runInWorker("noop", { delayMs: 20, value: "d" }),
    ]);
    // Second burst must NOT have spawned any new workers.
    expect(spawnCount.value).toBe(2);
    expect(__testing.getIdleWorkerCount("noop")).toBe(2);
    expect(__testing.getTotalWorkerCount()).toBe(2);
  });

  it("keeps separate idle pools per worker script (within the global cap)", async () => {
    // Different scripts can't share a worker (each loads its own code), so
    // the pool keys idle workers by name. With one of each, total idle = 2,
    // which fits inside the global cap.
    await runInWorker("script-a", { delayMs: 5, value: "a" });
    await runInWorker("script-b", { delayMs: 5, value: "b" });
    expect(spawnCount.value).toBe(2);
    expect(__testing.getIdleWorkerCount("script-a")).toBe(1);
    expect(__testing.getIdleWorkerCount("script-b")).toBe(1);
    expect(__testing.getTotalWorkerCount()).toBe(2);

    // Each subsequent call reuses the matching idle worker for its script.
    await runInWorker("script-a", { delayMs: 5, value: "a2" });
    await runInWorker("script-b", { delayMs: 5, value: "b2" });
    expect(spawnCount.value).toBe(2);
    expect(__testing.getTotalWorkerCount()).toBe(2);
  });

  it("enforces a GLOBAL idle cap of MAX_CONCURRENT_WORKERS across scripts", async () => {
    // Saturate the pool with two "alpha" workers so total idle = 2 (cap).
    await Promise.all([
      runInWorker("alpha", { delayMs: 10, value: 1 }),
      runInWorker("alpha", { delayMs: 10, value: 2 }),
    ]);
    expect(__testing.getIdleWorkerCount("alpha")).toBe(2);
    expect(__testing.getTotalWorkerCount()).toBe(2);

    // A job for a different script must spawn fresh (no idle "beta"
    // worker exists). When it releases back to the pool, the global cap
    // is exceeded — the OLDEST idle worker (an "alpha") must be evicted
    // so total live workers stays at MAX_CONCURRENT_WORKERS.
    await runInWorker("beta", { delayMs: 10, value: 3 });
    expect(__testing.getTotalWorkerCount()).toBeLessThanOrEqual(2);
    expect(__testing.getIdleWorkerCount("beta")).toBe(1);
    expect(__testing.getIdleWorkerCount("alpha")).toBe(1);

    // Another beta job reuses the cached beta worker — no new spawn,
    // total live workers remains at the cap.
    const before = spawnCount.value;
    await runInWorker("beta", { delayMs: 10, value: 4 });
    expect(spawnCount.value).toBe(before);
    expect(__testing.getTotalWorkerCount()).toBeLessThanOrEqual(2);
  });

  it("does not return a crashed worker to the idle pool", async () => {
    // A crash must take the worker permanently out of rotation. The next
    // call must spawn a fresh one rather than reusing the dead instance.
    await expect(
      runInWorker("noop", { crash: true, message: "boom" }),
    ).rejects.toThrow("boom");
    expect(__testing.getIdleWorkerCount("noop")).toBe(0);
    expect(__testing.getTotalWorkerCount()).toBe(0);
    const before = spawnCount.value;

    const ok = await runInWorker<string>("noop", { delayMs: 5, value: "after" });
    expect(ok).toBe("after");
    expect(spawnCount.value).toBe(before + 1);
    expect(__testing.getIdleWorkerCount("noop")).toBe(1);
  });

  it("shutdownWorkerPool terminates all idle workers", async () => {
    // Warm up a couple of workers and then drain the pool. After shutdown
    // there must be zero live workers left — graceful shutdown semantics.
    await Promise.all([
      runInWorker("noop", { delayMs: 5, value: 1 }),
      runInWorker("noop", { delayMs: 5, value: 2 }),
    ]);
    expect(__testing.getTotalWorkerCount()).toBe(2);

    await __testing.resetPool();

    expect(__testing.getTotalWorkerCount()).toBe(0);
    expect(__testing.getIdleWorkerCount("noop")).toBe(0);
  });

  it("shutdownWorkerPool rejects in-flight jobs instead of leaving promises hanging", async () => {
    // A job in flight when shutdown begins must be rejected — otherwise the
    // caller's request hangs forever. Use a long delay so the FakeWorker's
    // setTimeout doesn't fire before we shut down.
    const slow = runInWorker("noop", { delayMs: 10_000, value: "never" });
    // Yield so postMessage runs and the job is registered as pending.
    await new Promise((r) => setImmediate(r));
    expect(__testing.getActiveCount()).toBe(1);
    expect(__testing.getTotalWorkerCount()).toBe(1);

    await __testing.resetPool();

    await expect(slow).rejects.toThrow(/shutting down/i);
    // Slot must be released and the worker count must be back to zero.
    expect(__testing.getActiveCount()).toBe(0);
    expect(__testing.getTotalWorkerCount()).toBe(0);
  });
});
