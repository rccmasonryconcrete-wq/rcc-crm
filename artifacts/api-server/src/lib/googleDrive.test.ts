import { describe, it, expect, vi, beforeEach } from "vitest";

// Stub the Drive HTTP client at the connectors layer so we can drive the
// retry / 404 logic deterministically without doing any real network IO.
const proxyMock = vi.fn();
vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy(_name: string, path: string, init?: RequestInit) {
      return proxyMock(path, init);
    }
  },
}));

import {
  TtlLruCache,
  uploadFileToDrive,
  isBotChallengeResponse,
  driveErrorSnippet,
  DriveFolderNotFoundError,
  uploadFileToJobFolder,
  getJobFolderId,
  invalidateJobFolderCache,
  invalidateRccRootFolderId,
} from "./googleDrive";

describe("TtlLruCache", () => {
  it("returns set values within the TTL window", () => {
    let now = 1_000;
    const cache = new TtlLruCache<string, string>(10, 100, () => now);
    cache.set("a", "alpha");
    expect(cache.get("a")).toBe("alpha");
    now += 50;
    expect(cache.get("a")).toBe("alpha");
  });

  it("returns undefined and evicts after the TTL elapses", () => {
    let now = 1_000;
    const cache = new TtlLruCache<string, string>(10, 100, () => now);
    cache.set("a", "alpha");
    now += 100;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("evicts the least-recently-used entry when maxSize is exceeded", () => {
    let now = 0;
    const cache = new TtlLruCache<string, string>(2, 1_000_000, () => now);
    cache.set("a", "1");
    now += 1;
    cache.set("b", "2");
    now += 1;
    // Touch "a" so "b" is now the LRU.
    expect(cache.get("a")).toBe("1");
    now += 1;
    cache.set("c", "3");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("1");
    expect(cache.get("c")).toBe("3");
    expect(cache.size).toBe(2);
  });

  it("supports delete and clear", () => {
    const cache = new TtlLruCache<string, number>(5, 1_000_000);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get("b")).toBeUndefined();
  });

  it("refreshes insertedAt when a key is re-set", () => {
    let now = 1_000;
    const cache = new TtlLruCache<string, string>(5, 100, () => now);
    cache.set("a", "first");
    now += 90;
    cache.set("a", "second");
    now += 50;
    // Total elapsed since first set is 140ms, but since re-set only 50ms.
    expect(cache.get("a")).toBe("second");
    now += 60;
    expect(cache.get("a")).toBeUndefined();
  });

  it("rejects non-positive maxSize and ttlMs", () => {
    expect(() => new TtlLruCache(0, 100)).toThrow();
    expect(() => new TtlLruCache(10, 0)).toThrow();
  });
});

// --- Helpers for the Drive HTTP mock ---------------------------------------

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
  headers?: { get: (name: string) => string | null };
  body?: unknown;
}

function isRootSearch(path: string): boolean {
  // Drive search query is built as `name='RCC' and ...` for the root and
  // `name='RCC# X' and ...` for job folders. encodeURIComponent encodes `=`
  // to `%3D` but leaves single quotes untouched (they're unreserved), so the
  // root request URL contains the literal substring `name%3D'RCC'%20and`.
  return path.includes("name%3D'RCC'%20and");
}

function jsonResponse(body: unknown, status = 200): FakeResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => text,
  };
}

function notFoundResponseForId(id: string, status = 404): FakeResponse {
  const reason = status === 410 ? "fileGone" : "notFound";
  const message = status === 410 ? `File is gone: ${id}.` : `File not found: ${id}.`;
  const body = {
    error: {
      code: status,
      message,
      errors: [{ domain: "global", reason, message }],
    },
  };
  return {
    ok: false,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("uploadFileToJobFolder retry on stale folder id", () => {
  beforeEach(() => {
    proxyMock.mockReset();
    // Each test starts with empty caches so behaviour is deterministic.
    invalidateJobFolderCache(1, null, "Job-Title");
    invalidateJobFolderCache(1, "RCC-1", "Job-Title");
    invalidateJobFolderCache(1, "RCC-1", "anything");
    invalidateRccRootFolderId();
  });

  it("happy path: resolves the folder once and uploads without retry", async () => {
    proxyMock.mockImplementation((path: string) => {
      if (path.startsWith("/drive/v3/files?q=")) {
        if (path.includes("RCC")) return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
        return jsonResponse({ files: [{ id: "folder-id", name: "RCC# 1" }] });
      }
      if (path.startsWith("/upload/drive/v3/files?uploadType=multipart")) {
        return jsonResponse({ id: "drive-file-id", webViewLink: "https://link" });
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    const result = await uploadFileToJobFolder(1, "1", "Job-Title", Buffer.from("hello"), "f.txt", "text/plain");

    expect(result).toEqual({ driveFileId: "drive-file-id", webViewLink: "https://link" });
    // 1 search for "RCC", 1 search for "RCC# 1", 1 upload = 3 calls.
    expect(proxyMock).toHaveBeenCalledTimes(3);
  });

  it("retries once when the cached folder id 404s on upload, re-resolving the folder", async () => {
    // Pre-warm the cache with a stale folder id so the first upload uses it.
    proxyMock.mockImplementation((path: string) => {
      if (isRootSearch(path)) {
        return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
      }
      // Lookup for "RCC# 2" returns the stale folder id.
      return jsonResponse({ files: [{ id: "stale-folder", name: "RCC# 2" }] });
    });
    await getJobFolderId(1, "2", "Job-Title");
    proxyMock.mockReset();

    let uploadCalls = 0;
    proxyMock.mockImplementation((path: string, init?: RequestInit) => {
      // Folder lookups (search): root and re-resolution after invalidation.
      if (path.startsWith("/drive/v3/files?q=")) {
        if (isRootSearch(path)) {
          return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
        }
        // After invalidation, the new search returns a fresh folder id.
        return jsonResponse({ files: [{ id: "fresh-folder", name: "RCC# 2" }] });
      }
      // Upload: first attempt uses the stale id and 404s; the retry uses the
      // fresh folder id and succeeds.
      if (path.startsWith("/upload/drive/v3/files")) {
        uploadCalls += 1;
        const body = init?.body as Buffer | undefined;
        const bodyStr = body ? body.toString() : "";
        if (uploadCalls === 1) {
          expect(bodyStr).toContain("stale-folder");
          return notFoundResponseForId("stale-folder");
        }
        expect(bodyStr).toContain("fresh-folder");
        return jsonResponse({ id: "uploaded-id", webViewLink: "" });
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    const result = await uploadFileToJobFolder(1, "2", "Job-Title", Buffer.from("data"), "f.txt", "text/plain");

    expect(result.driveFileId).toBe("uploaded-id");
    expect(uploadCalls).toBe(2);
  });

  it("surfaces the second 404 as DriveFolderNotFoundError when the retry also fails", async () => {
    // Pre-warm cache so the first upload uses a known stale id.
    proxyMock.mockImplementation((path: string) => {
      if (isRootSearch(path)) {
        return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
      }
      return jsonResponse({ files: [{ id: "stale-folder", name: "RCC# 3" }] });
    });
    await getJobFolderId(1, "3", "Job-Title");
    proxyMock.mockReset();

    let uploadCalls = 0;
    proxyMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.startsWith("/drive/v3/files?q=")) {
        if (isRootSearch(path)) {
          return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
        }
        // Both lookups (initial cache hit and force-refresh) point to ids that
        // remain dead from Drive's perspective for this test.
        return jsonResponse({ files: [{ id: "still-stale-folder", name: "RCC# 3" }] });
      }
      if (path.startsWith("/upload/drive/v3/files")) {
        uploadCalls += 1;
        const body = init?.body as Buffer | undefined;
        const bodyStr = body ? body.toString() : "";
        const failingId = uploadCalls === 1 ? "stale-folder" : "still-stale-folder";
        expect(bodyStr).toContain(failingId);
        return notFoundResponseForId(failingId);
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    await expect(
      uploadFileToJobFolder(1, "3", "Job-Title", Buffer.from("data"), "f.txt", "text/plain"),
    ).rejects.toBeInstanceOf(DriveFolderNotFoundError);
    expect(uploadCalls).toBe(2);
  });

  it("treats HTTP 410 (Gone) on the parent folder the same as 404 and retries once", async () => {
    // Pre-warm the cache with a stale folder id so the first upload uses it.
    proxyMock.mockImplementation((path: string) => {
      if (isRootSearch(path)) {
        return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
      }
      return jsonResponse({ files: [{ id: "gone-folder", name: "RCC# 6" }] });
    });
    await getJobFolderId(1, "6", "Job-Title");
    proxyMock.mockReset();

    let uploadCalls = 0;
    proxyMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.startsWith("/drive/v3/files?q=")) {
        if (isRootSearch(path)) {
          return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
        }
        return jsonResponse({ files: [{ id: "fresh-folder", name: "RCC# 6" }] });
      }
      if (path.startsWith("/upload/drive/v3/files")) {
        uploadCalls += 1;
        const body = init?.body as Buffer | undefined;
        const bodyStr = body ? body.toString() : "";
        if (uploadCalls === 1) {
          expect(bodyStr).toContain("gone-folder");
          return notFoundResponseForId("gone-folder", 410);
        }
        expect(bodyStr).toContain("fresh-folder");
        return jsonResponse({ id: "uploaded-id-410", webViewLink: "" });
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    const result = await uploadFileToJobFolder(1, "6", "Job-Title", Buffer.from("data"), "f.txt", "text/plain");
    expect(result.driveFileId).toBe("uploaded-id-410");
    expect(uploadCalls).toBe(2);
  });

  it("does not retry on non-404 upload errors", async () => {
    proxyMock.mockImplementation((path: string) => {
      if (path.startsWith("/drive/v3/files?q=")) {
        if (isRootSearch(path)) {
          return jsonResponse({ files: [{ id: "root-id", name: "RCC" }] });
        }
        return jsonResponse({ files: [{ id: "real-folder", name: "RCC# 4" }] });
      }
      if (path.startsWith("/upload/drive/v3/files")) {
        return jsonResponse({ error: "boom" }, 500);
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    await expect(
      uploadFileToJobFolder(1, "4", "Job-Title", Buffer.from("data"), "f.txt", "text/plain"),
    ).rejects.toThrow(/Google Drive upload failed/);
    // Should NOT be a DriveFolderNotFoundError.
    await expect(
      uploadFileToJobFolder(1, "4", "Job-Title", Buffer.from("data"), "f.txt", "text/plain"),
    ).rejects.not.toBeInstanceOf(DriveFolderNotFoundError);
  });
});

describe("getJobFolderId stale-root retry", () => {
  beforeEach(() => {
    proxyMock.mockReset();
    invalidateRccRootFolderId();
    invalidateJobFolderCache(1, "5", "Job-Title");
  });

  it("invalidates the cached root and retries when findOrCreateFolder reports the parent is gone", async () => {
    let rootSearches = 0;
    let childSearches = 0;
    proxyMock.mockImplementation((path: string) => {
      if (path.startsWith("/drive/v3/files?q=")) {
        if (isRootSearch(path)) {
          rootSearches += 1;
          // First root lookup returns a stale id; the forced re-resolution
          // returns the real one.
          return jsonResponse({
            files: [{ id: rootSearches === 1 ? "stale-root" : "fresh-root", name: "RCC" }],
          });
        }
        childSearches += 1;
        // First child search uses the stale root → 404 on the parent.
        if (childSearches === 1) {
          expect(path).toContain("stale-root");
          return notFoundResponseForId("stale-root");
        }
        expect(path).toContain("fresh-root");
        return jsonResponse({ files: [{ id: "child-folder", name: "RCC# 5" }] });
      }
      throw new Error(`Unexpected proxy call: ${path}`);
    });

    const id = await getJobFolderId(1, "5", "Job-Title");
    expect(id).toBe("child-folder");
    expect(rootSearches).toBe(2);
    expect(childSearches).toBe(2);
  });
});

describe("bot-challenge handling on the Drive proxy", () => {
  const CHALLENGE_HTML =
    '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>' +
    '<script src="https://challenges.cloudflare.com/x.js"></script>' +
    "<p>" + "x".repeat(5000) + "</p></html>";

  function challengeResponse(): FakeResponse {
    return {
      ok: false,
      status: 403,
      json: async () => ({}),
      text: async () => CHALLENGE_HTML,
    };
  }

  beforeEach(() => {
    proxyMock.mockReset();
    vi.useRealTimers();
  });

  it("isBotChallengeResponse detects challenge pages, ignores real Drive errors", () => {
    expect(isBotChallengeResponse(403, CHALLENGE_HTML)).toBe(true);
    expect(isBotChallengeResponse(503, CHALLENGE_HTML)).toBe(true);
    expect(isBotChallengeResponse(403, '{"error":{"code":403,"message":"rate"}}')).toBe(false);
    expect(isBotChallengeResponse(200, CHALLENGE_HTML)).toBe(false);
  });

  it("driveErrorSnippet keeps JSON errors but truncates HTML pages hard", () => {
    const json = '{"error":{"code":404,"message":"File not found: abc."}}';
    expect(driveErrorSnippet(json)).toBe(json);
    const snippet = driveErrorSnippet(CHALLENGE_HTML);
    expect(snippet.length).toBeLessThan(250);
    expect(snippet).toContain("[HTML error page]");
  });

  it("retries a challenged upload and succeeds on a later attempt", async () => {
    vi.useFakeTimers();
    proxyMock
      .mockResolvedValueOnce(challengeResponse())
      .mockResolvedValueOnce(challengeResponse())
      .mockResolvedValueOnce(jsonResponse({ id: "file-1", webViewLink: "http://link" }));

    const p = uploadFileToDrive(Buffer.from("%PDF-1.4 test"), "r.pdf", "application/pdf", "folder-1");
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await p;
    expect(result.driveFileId).toBe("file-1");
    expect(proxyMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("surfaces a readable error (not the HTML page) when the challenge persists", async () => {
    vi.useFakeTimers();
    proxyMock.mockResolvedValue(challengeResponse());

    const p = uploadFileToDrive(Buffer.from("x"), "r.pdf", "application/pdf", "folder-1").catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("temporary network security check");
    expect((err as Error).message).not.toContain("Just a moment");
    expect(proxyMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("does not retry real (non-challenge) Drive errors", async () => {
    proxyMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 403, message: "insufficientPermissions" } }, 403),
    );
    await expect(
      uploadFileToDrive(Buffer.from("x"), "r.pdf", "application/pdf", "folder-1"),
    ).rejects.toThrow(/insufficientPermissions/);
    expect(proxyMock).toHaveBeenCalledTimes(1);
  });
});
