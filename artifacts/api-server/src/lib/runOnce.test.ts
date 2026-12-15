import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { selectMock, insertMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  insertMock: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: { select: selectMock, insert: insertMock },
  startupMigrationsTable: { name: { columnName: "name" } },
}));

import { runOnce } from "./runOnce";

function mockSelectReturns(rows: Array<{ name: string }>): void {
  selectMock.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve(rows),
      }),
    }),
  });
}

function mockInsertSuccess(): {
  values: ReturnType<typeof vi.fn>;
  onConflictDoNothing: ReturnType<typeof vi.fn>;
} {
  const onConflictDoNothing = vi.fn().mockResolvedValue(undefined);
  const values = vi.fn().mockReturnValue({ onConflictDoNothing });
  insertMock.mockReturnValue({ values });
  return { values, onConflictDoNothing };
}

describe("runOnce", () => {
  beforeEach(() => {
    selectMock.mockReset();
    insertMock.mockReset();
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips the callback and does not insert when a row already exists", async () => {
    mockSelectReturns([{ name: "already-ran" }]);
    const fn = vi.fn().mockResolvedValue(undefined);

    await runOnce("already-ran", fn);

    expect(fn).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("runs the callback and records a row when no row exists", async () => {
    mockSelectReturns([]);
    const { values, onConflictDoNothing } = mockInsertSuccess();
    const fn = vi.fn().mockResolvedValue(undefined);

    await runOnce("new-migration", fn);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledWith({ name: "new-migration" });
    expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
  });

  it("does NOT insert a row when the callback throws", async () => {
    mockSelectReturns([]);
    const fn = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(runOnce("failing-migration", fn)).rejects.toThrow("boom");

    expect(fn).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("propagates the original error from the callback to the caller", async () => {
    mockSelectReturns([]);
    const original = new Error("original failure");
    const fn = vi.fn().mockRejectedValue(original);

    let caught: unknown;
    try {
      await runOnce("propagating-migration", fn);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(original);
  });

  it("runs the callback before inserting the bookkeeping row", async () => {
    mockSelectReturns([]);
    const order: string[] = [];
    const onConflictDoNothing = vi.fn().mockImplementation(() => {
      order.push("insert");
      return Promise.resolve();
    });
    const values = vi.fn().mockReturnValue({ onConflictDoNothing });
    insertMock.mockReturnValue({ values });
    const fn = vi.fn().mockImplementation(async () => {
      order.push("callback");
    });

    await runOnce("ordered-migration", fn);

    expect(order).toEqual(["callback", "insert"]);
  });
});
