// Shared mock for the `db` export of `@workspace/db`. Drizzle's query
// builder uses fluent chains like `db.select(...).from(...).where(...)`
// that ultimately resolve to a row array. We replace `db` with a proxy
// whose method-call chain always points back at the same proxy and whose
// `await` resolves to a queued result.
//
// Tests push results onto the queue in the order the route under test
// will consume them: each top-level `db.select` / `db.insert` /
// `db.update` / `db.delete` shifts the next entry off the queue.
// Intermediate chain methods (`.from`, `.where`, `.values`, `.returning`,
// `.leftJoin`, `.orderBy`, `.set`, `.$dynamic`, etc.) are no-ops that just
// keep the chain going.

// A queue entry is normally a plain row array (the success path).
// Tests can also queue an `Error` instance via `queueDbError(err)` to
// stage a realistic rejection — e.g. to verify a savepoint-isolated
// insert is treated as best-effort and doesn't poison the surrounding
// transaction. The Error is awaited as a rejected promise the next time
// a top-level builder is awaited.
const dbResults: unknown[] = [];

function makeBuilder(result: unknown, op?: DbOperation) {
  // The proxy target is a callable function so accidentally invoking
  // `proxy()` is harmless. `get` returns either Promise methods (so the
  // proxy is awaitable) or another method that returns the same proxy.
  // The underlying promise is built lazily on first access of a Promise
  // method so an Error result becomes a rejected promise only when await
  // actually attaches a handler — that way tests can stage "the next op
  // throws" by queueing an Error without producing an unhandled rejection.
  const target: unknown = function noop() {
    return proxy;
  };
  let promise: Promise<unknown> | null = null;
  const buildPromise = () => {
    if (!promise) {
      promise = result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    }
    return promise;
  };
  const proxy: unknown = new Proxy(target as object, {
    get(_t, prop) {
      if (prop === "then") return buildPromise().then.bind(buildPromise());
      if (prop === "catch") return buildPromise().catch.bind(buildPromise());
      if (prop === "finally") return buildPromise().finally.bind(buildPromise());
      if (typeof prop === "symbol") return undefined;
      if (op && prop === "values") {
        return (arg: unknown) => {
          (op.valuesArgs ??= []).push(arg);
          return proxy;
        };
      }
      if (op && prop === "set") {
        return (arg: unknown) => {
          (op.setArgs ??= []).push(arg);
          return proxy;
        };
      }
      if (op && prop === "where") {
        return (arg: unknown) => {
          (op.whereArgs ??= []).push(arg);
          return proxy;
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}

// `tx` mirrors the same queue so callers can stage results for both the
// outer `db.*` calls and the inner `tx.*` calls in the order the route
// will consume them.
//
// `execute` is used by routes that issue raw SQL (e.g. advisory locks).
// It returns a resolved promise without consuming the result queue, since
// these calls don't return rows the route cares about. Tests can spy on
// `executeCalls` to assert that an advisory lock was acquired.
export const executeCalls: unknown[] = [];

// Per-call tracking for tests that need to assert *which* table got an
// insert / update / delete (e.g. "the open job was UPDATEd, not INSERTed").
// `table` is the first argument the route passed to the top-level method
// (`tx.insert(jobsTable)` → `table === jobsTable`). For `select`, the
// first argument is the projection object, so `table` is the value passed
// to the chained `.from(table)` call instead.
export type DbOpKind = "select" | "update" | "insert" | "delete";
export type DbOpScope = "db" | "tx";
export interface DbOperation {
  scope: DbOpScope;
  method: DbOpKind;
  table: unknown;
  // For `select`, captures every argument passed to chained `.where(...)`
  // calls on this builder. Lets tests assert that filter parameters were
  // translated into Drizzle SQL conditions and forwarded to the query.
  whereArgs?: unknown[];
  // For `insert` / `update`, captures the row payload passed to
  // chained `.values(...)` / `.set(...)`. Lets tests assert that an
  // audit-log insert was written with the right shape.
  valuesArgs?: unknown[];
  setArgs?: unknown[];
}
export const dbOperations: DbOperation[] = [];

function recordOp(scope: DbOpScope, method: DbOpKind, table: unknown) {
  const op: DbOperation = { scope, method, table };
  dbOperations.push(op);
  return op;
}

// Like `makeBuilder`, but for `select` we also intercept `.from(table)`
// so the recorded operation captures the table being queried. All other
// chained methods (`.where`, `.orderBy`, `.limit`, `.for`, etc.) keep
// returning the same proxy so awaiting still resolves to the queued row
// array.
function makeSelectBuilder(op: DbOperation, result: unknown) {
  const promise = Promise.resolve(result);
  const target: unknown = function noop() {
    return proxy;
  };
  const proxy: unknown = new Proxy(target as object, {
    get(_t, prop) {
      if (prop === "then") return promise.then.bind(promise);
      if (prop === "catch") return promise.catch.bind(promise);
      if (prop === "finally") return promise.finally.bind(promise);
      if (typeof prop === "symbol") return undefined;
      if (prop === "from") {
        return (table: unknown) => {
          op.table = table;
          return proxy;
        };
      }
      if (prop === "where") {
        return (arg: unknown) => {
          (op.whereArgs ??= []).push(arg);
          return proxy;
        };
      }
      return () => proxy;
    },
  });
  return proxy;
}

type TxProxy = {
  select: () => unknown;
  selectDistinctOn: () => unknown;
  update: (table: unknown) => unknown;
  insert: (table: unknown) => unknown;
  delete: (table: unknown) => unknown;
  execute: (sql: unknown) => Promise<unknown[]>;
  transaction: <T>(cb: (sp: TxProxy) => Promise<T>) => Promise<T>;
};

const txProxy: TxProxy = {
  select: () => {
    const op = recordOp("tx", "select", undefined);
    return makeSelectBuilder(op, dbResults.shift() ?? []);
  },
  // Mirrors `mockDb.selectDistinctOn`: routes use `tx.selectDistinctOn([col],
  // projection)` inside a transaction (e.g. rtp.ts dedupes the job row). It
  // behaves like `select` for the mock — records the queried table and
  // resolves to the next queued row array.
  selectDistinctOn: () => {
    const op = recordOp("tx", "select", undefined);
    return makeSelectBuilder(op, dbResults.shift() ?? []);
  },
  update: (table: unknown) => {
    const op = recordOp("tx", "update", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  insert: (table: unknown) => {
    const op = recordOp("tx", "insert", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  delete: (table: unknown) => {
    const op = recordOp("tx", "delete", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  execute: (sql: unknown) => {
    executeCalls.push(sql);
    return Promise.resolve([]);
  },
  // Drizzle exposes `tx.transaction(cb)` to open a SAVEPOINT inside an
  // existing transaction. Tests model a savepoint as "run cb with the
  // same tx proxy; if cb throws, the throw propagates so the caller's
  // try/catch can decide whether to swallow it (mirroring how the real
  // ROLLBACK TO SAVEPOINT keeps the outer transaction alive)."
  transaction: async <T>(cb: (sp: TxProxy) => Promise<T>): Promise<T> => {
    return cb(txProxy);
  },
};

// Tracks every db.transaction(...) call so tests can assert on the
// isolation-level options the route passed (e.g. that authorization
// lookups are wrapped in a REPEATABLE READ snapshot for TOCTOU safety).
export interface TransactionCall {
  isolationLevel?: string;
  accessMode?: string;
  deferrable?: boolean;
}
export const transactionCalls: TransactionCall[] = [];

export const mockDb = {
  select: () => {
    const op = recordOp("db", "select", undefined);
    return makeSelectBuilder(op, dbResults.shift() ?? []);
  },
  // Drizzle's `selectDistinctOn([col], projection)` is a SELECT variant
  // used by routes like permits.ts and jobs.ts to dedupe rows on a key.
  // For test purposes it behaves identically to `select`: it returns a
  // builder whose `.from(table)` records the queried table and whose
  // chained methods all resolve to the next queued row array.
  selectDistinctOn: () => {
    const op = recordOp("db", "select", undefined);
    return makeSelectBuilder(op, dbResults.shift() ?? []);
  },
  update: (table: unknown) => {
    const op = recordOp("db", "update", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  insert: (table: unknown) => {
    const op = recordOp("db", "insert", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  delete: (table: unknown) => {
    const op = recordOp("db", "delete", table);
    return makeBuilder(dbResults.shift() ?? [], op);
  },
  execute: (sql: unknown) => {
    executeCalls.push(sql);
    return Promise.resolve([]);
  },
  transaction: async <T>(
    cb: (tx: typeof txProxy) => Promise<T>,
    config?: TransactionCall,
  ): Promise<T> => {
    transactionCalls.push({
      isolationLevel: config?.isolationLevel,
      accessMode: config?.accessMode,
      deferrable: config?.deferrable,
    });
    return cb(txProxy);
  },
};

export function queueDbResults(...results: unknown[]) {
  dbResults.push(...results);
}

// Stage a rejected promise for the next builder that gets awaited
// (e.g. the next `tx.insert(...).values(...)`). Mirrors a real Postgres
// failure so tests can verify a savepoint-isolated insert is treated as
// best-effort and doesn't poison the surrounding transaction.
export function queueDbError(err: Error) {
  dbResults.push(err);
}

export function resetDbQueue() {
  dbResults.length = 0;
  executeCalls.length = 0;
  dbOperations.length = 0;
  transactionCalls.length = 0;
}
