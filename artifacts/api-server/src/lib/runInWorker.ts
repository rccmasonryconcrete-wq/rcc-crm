import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import path from "node:path";

// `__filename` is auto-defined by esbuild inside the production CJS bundle
// scope. In dev (tsx, ESM) it is undefined; the `typeof` guard below handles
// both cases without ReferenceError.
declare const __filename: string | undefined;

// Bounded concurrency: never run more than this many PDF-generation jobs at
// once. Each worker thread spawns a fresh V8 isolate (~30 MB) and pulls
// PDFKit + sharp into memory, so an unbounded queue would let a burst of
// invoice/quote generations exhaust the container's memory budget. Pooled
// workers stay alive between jobs, so this also caps how many idle workers
// of a given script we keep cached.
const MAX_CONCURRENT_WORKERS = 2;

let activeWorkers = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  activeWorkers++;
}

function releaseSlot(): void {
  activeWorkers--;
  const next = waiters.shift();
  if (next) next();
}

// Resolve the on-disk path of a worker script, accounting for the difference
// between dev (tsx running ./src/index.ts) and prod (esbuild-bundled
// dist/index.cjs alongside dist/workers/*.cjs).
function resolveWorkerPath(workerName: string): string {
  // In the production CJS bundle, esbuild defines `__filename` in the wrapped
  // module scope and empties `import.meta.url`. In dev (tsx ESM) it's the
  // other way around. Detect which is available and use it.
  if (typeof __filename === "string") {
    // Bundled CJS: __filename is .../dist/index.cjs.
    // Workers are at .../dist/workers/<name>.cjs (see build.ts).
    return path.resolve(path.dirname(__filename), "workers", `${workerName}.cjs`);
  }

  // Dev (tsx ESM): import.meta.url is .../src/lib/runInWorker.ts.
  // Workers are at .../src/workers/<name>.ts.
  const here = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(here), "..", "workers", `${workerName}.ts`);
}

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface PoolWorker {
  worker: Worker;
  name: string;
  pending: Map<number, PendingJob>;
  // Set once the worker has errored, exited, or been terminated. A dead
  // worker is removed from the idle pool and never handed out again.
  dead: boolean;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

// Idle workers keyed by worker script name. Each entry is a stack so we
// reuse the most-recently-used worker first (keeps its V8/code cache hot).
const idlePool: Map<string, PoolWorker[]> = new Map();
// Global insertion-order list of every idle worker across all scripts.
// Used to evict the OLDEST idle worker when the global cap is exceeded
// (e.g. a "quote" worker is idle and an "invoice" job finishes and would
// push total idle past MAX_CONCURRENT_WORKERS). Keeping this in sync with
// `idlePool` lets us enforce a single global cap rather than a per-script
// cap, which would otherwise let total live workers grow to N_scripts * 2.
const idleOrder: PoolWorker[] = [];
// Tracks every live worker (idle or in-flight) so graceful shutdown can
// terminate them in one pass.
const allWorkers: Set<PoolWorker> = new Set();
let nextJobId = 1;

function removeFromIdle(pw: PoolWorker): void {
  const pool = idlePool.get(pw.name);
  if (pool) {
    const idx = pool.indexOf(pw);
    if (idx >= 0) pool.splice(idx, 1);
  }
  const orderIdx = idleOrder.indexOf(pw);
  if (orderIdx >= 0) idleOrder.splice(orderIdx, 1);
}

function evictOldestIdle(): void {
  // Pop the head of the global insertion-order list — the worker that has
  // been idle the longest. Terminate it to bound memory.
  const victim = idleOrder.shift();
  if (!victim) return;
  const pool = idlePool.get(victim.name);
  if (pool) {
    const i = pool.indexOf(victim);
    if (i >= 0) pool.splice(i, 1);
  }
  victim.dead = true;
  allWorkers.delete(victim);
  victim.worker.terminate().catch(() => {});
}

function markDead(pw: PoolWorker, err: Error): void {
  if (pw.dead) return;
  pw.dead = true;
  allWorkers.delete(pw);
  removeFromIdle(pw);
  // Reject every in-flight job that was attached to this worker. The pool
  // does not retry — the caller sees the same error a single-shot worker
  // would have produced.
  const pending = Array.from(pw.pending.values());
  pw.pending.clear();
  for (const job of pending) job.reject(err);
}

function createPoolWorker(workerName: string): PoolWorker {
  // Inherit `execArgv` explicitly so the dev runtime's tsx loader (registered
  // via `--require` and `--import` on the parent) is also active inside the
  // worker. Without this, a worker spawned from tsx-running ESM TypeScript
  // would fall back to bare-Node ESM resolution and fail to load `.ts`
  // imports from the worker entry script.
  const worker = new Worker(resolveWorkerPath(workerName), {
    execArgv: process.execArgv,
  });
  const pw: PoolWorker = {
    worker,
    name: workerName,
    pending: new Map(),
    dead: false,
  };

  worker.on("message", (msg: WorkerResponse) => {
    if (!msg || typeof msg.id !== "number") return;
    const handler = pw.pending.get(msg.id);
    if (!handler) return;
    pw.pending.delete(msg.id);
    if (msg.ok) {
      handler.resolve(msg.result);
    } else {
      handler.reject(new Error(msg.error || "Worker returned malformed response"));
    }
  });

  worker.on("error", (err) => {
    markDead(pw, err instanceof Error ? err : new Error(String(err)));
  });

  worker.on("exit", (code) => {
    // A clean exit (code 0) after `terminate()` is normal during shutdown
    // and during surplus-worker cleanup; nothing pending should be present.
    // An exit while jobs are still pending means the worker died before
    // posting back, so we reject them with an explicit error.
    if (pw.pending.size > 0) {
      markDead(pw, new Error(`Worker exited with code ${code} before posting a result`));
    } else if (!pw.dead) {
      pw.dead = true;
      allWorkers.delete(pw);
      removeFromIdle(pw);
    }
  });

  allWorkers.add(pw);
  // Idle workers should not keep the parent event loop alive. We `ref()`
  // again whenever a worker is checked out for a job and `unref()` when it
  // is returned to the pool, so the process can shut down cleanly even
  // while idle workers are cached.
  if (typeof worker.unref === "function") worker.unref();
  return pw;
}

function acquireWorker(workerName: string): PoolWorker {
  const pool = idlePool.get(workerName);
  while (pool && pool.length > 0) {
    const candidate = pool.pop();
    if (candidate && !candidate.dead) {
      // Also remove from the global idle-order list so the cap accounting
      // stays correct.
      const orderIdx = idleOrder.indexOf(candidate);
      if (orderIdx >= 0) idleOrder.splice(orderIdx, 1);
      if (typeof candidate.worker.ref === "function") candidate.worker.ref();
      return candidate;
    }
  }
  const fresh = createPoolWorker(workerName);
  if (typeof fresh.worker.ref === "function") fresh.worker.ref();
  return fresh;
}

function releaseWorker(pw: PoolWorker): void {
  if (pw.dead) return;
  // Enforce a single GLOBAL cap on cached idle workers, not a per-script
  // cap. With at most MAX_CONCURRENT_WORKERS jobs in flight at once we
  // never need more than that many idle workers total. If returning this
  // worker would exceed the cap, terminate the OLDEST idle worker first
  // (LRU eviction) to make room while preserving recently-used workers.
  while (idleOrder.length >= MAX_CONCURRENT_WORKERS) {
    evictOldestIdle();
  }
  let pool = idlePool.get(pw.name);
  if (!pool) {
    pool = [];
    idlePool.set(pw.name, pool);
  }
  pool.push(pw);
  idleOrder.push(pw);
  if (typeof pw.worker.unref === "function") pw.worker.unref();
}

// Test-only introspection of the limiter / pool state. Exposed so unit
// tests can verify queueing and reuse behavior without resorting to flaky
// timing assertions. Not part of the module's public API; production code
// MUST NOT depend on these.
export const __testing = {
  getActiveCount: (): number => activeWorkers,
  getWaiterCount: (): number => waiters.length,
  getMaxConcurrentWorkers: (): number => MAX_CONCURRENT_WORKERS,
  getIdleWorkerCount: (workerName: string): number =>
    idlePool.get(workerName)?.length ?? 0,
  getTotalWorkerCount: (): number => allWorkers.size,
  resetPool: async (): Promise<void> => {
    await shutdownWorkerPool();
  },
};

/**
 * Send `payload` to a pooled worker thread for the named script and resolve
 * with the result the worker posts back. Workers are kept alive between
 * jobs to avoid the ~100-500ms startup cost of loading PDFKit (and the tsx
 * loader in dev). The worker script is expected to listen on `parentPort`
 * for `{ id, payload }` messages and post back `{ id, ok, result | error }`.
 *
 * A bounded concurrency guard caps the number of in-flight workers to keep
 * memory usage predictable under load.
 */
export async function runInWorker<TResult, TPayload = unknown>(
  workerName: string,
  payload: TPayload,
): Promise<TResult> {
  await acquireSlot();
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      releaseSlot();
    }
  };

  let pw: PoolWorker;
  try {
    pw = acquireWorker(workerName);
  } catch (err) {
    release();
    throw err;
  }

  const id = nextJobId++;
  return await new Promise<TResult>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      cb();
      // Order matters: return the worker to the idle pool BEFORE freeing
      // the slot so the next queued caller is guaranteed to see a warm
      // worker rather than racing to spawn a fresh one.
      releaseWorker(pw);
      release();
    };

    pw.pending.set(id, {
      resolve: (v) => finish(() => resolve(v as TResult)),
      reject: (err) => finish(() => reject(err)),
    });

    try {
      pw.worker.postMessage({ id, payload });
    } catch (err) {
      pw.pending.delete(id);
      // postMessage failure indicates a poisoned worker (e.g. closed port
      // or non-clonable payload). Don't return it to the pool.
      const error = err instanceof Error ? err : new Error(String(err));
      markDead(pw, error);
      finish(() => reject(error));
    }
  });
}

/**
 * Terminate every pooled worker. Call once during graceful shutdown to
 * release idle worker_threads — without this, the node process waits on
 * the workers even though they have nothing to do. Safe to call multiple
 * times.
 */
export async function shutdownWorkerPool(): Promise<void> {
  const workers = Array.from(allWorkers);
  allWorkers.clear();
  idlePool.clear();
  idleOrder.length = 0;
  await Promise.all(
    workers.map(async (pw) => {
      // Reject any in-flight jobs FIRST, before flipping `pw.dead`. Once
      // dead is true, the `exit` handler that fires from terminate() will
      // see `pw.dead` and skip its own rejection path — so we have to
      // settle pending promises here or callers will hang forever.
      const pending = Array.from(pw.pending.values());
      pw.pending.clear();
      for (const job of pending) {
        job.reject(new Error("Worker pool is shutting down"));
      }
      pw.dead = true;
      try {
        await pw.worker.terminate();
      } catch {
        // Best-effort: if terminate() throws, the worker is already gone.
      }
    }),
  );
}

let shutdownHooked = false;

/**
 * Install one-shot SIGTERM/SIGINT handlers that drain the worker pool
 * before re-delivering the signal to the default handler. Idempotent.
 */
function installShutdownHooks(): void {
  if (shutdownHooked) return;
  if (typeof process === "undefined" || typeof process.once !== "function") return;
  shutdownHooked = true;

  let exiting = false;
  const handle = (signal: NodeJS.Signals) => () => {
    if (exiting) return;
    exiting = true;
    shutdownWorkerPool().finally(() => {
      // Re-raise the signal under its default disposition so the process
      // honors whatever exit semantics the orchestrator expects. We use
      // `once`, so our handler is already gone by this point.
      try {
        process.kill(process.pid, signal);
      } catch {
        // If re-raise fails for any reason, fall back to a clean exit.
        process.exit(0);
      }
    });
  };

  process.once("SIGTERM", handle("SIGTERM"));
  process.once("SIGINT", handle("SIGINT"));
}

installShutdownHooks();
