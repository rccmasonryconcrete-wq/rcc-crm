import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";

// Control what the storage layer does per-test. The helper constructs a
// fresh `new ObjectStorageService()`, so we point its method at this stub.
const getObjectEntityFile = vi.fn();

vi.mock("./objectStorage", async () => {
  const actual = await vi.importActual<typeof import("./objectStorage")>("./objectStorage");
  return {
    ...actual,
    ObjectStorageService: class {
      getObjectEntityFile = getObjectEntityFile;
    },
  };
});

import { streamCompanyInsuranceDoc } from "./insuranceDocStream";
import { ObjectNotFoundError } from "./objectStorage";

// Minimal Express-Response stand-in that records what the helper writes.
function makeRes(accept = "") {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    sent: undefined as unknown,
    ended: false,
    headersSent: false,
    req: { headers: { accept } },
    status(code: number) { this.statusCode = code; return this; },
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
    getHeader(k: string) { return this.headers[k.toLowerCase()]; },
    json(o: unknown) { this.body = o; this.headersSent = true; this.ended = true; return this; },
    send(o: unknown) { this.sent = o; this.headersSent = true; this.ended = true; return this; },
    write() { this.headersSent = true; return true; },
    end() { this.ended = true; },
  };
  return res;
}

describe("streamCompanyInsuranceDoc", () => {
  beforeEach(() => {
    getObjectEntityFile.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("404s with a JSON 'not on file' message when no path is stored", async () => {
    const res = makeRes();
    await streamCompanyInsuranceDoc(res as never, { objectPath: null, fileName: null });
    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ error: "Document not on file" });
    expect(getObjectEntityFile).not.toHaveBeenCalled();
  });

  it("404s with a clear JSON message (not opaque) when the object is missing in storage", async () => {
    getObjectEntityFile.mockRejectedValueOnce(
      new ObjectNotFoundError("/bucket/.private/uploads/abc"),
    );
    const res = makeRes("application/json");
    await streamCompanyInsuranceDoc(res as never, { objectPath: "/objects/uploads/abc", fileName: "GL.pdf" });
    expect(res.statusCode).toBe(404);
    expect(String((res.body as { error: string }).error)).toMatch(/no longer available in storage/i);
  });

  it("returns a friendly HTML page for browser tabs when the object is missing", async () => {
    getObjectEntityFile.mockRejectedValueOnce(
      new ObjectNotFoundError("/bucket/.private/uploads/abc"),
    );
    const res = makeRes("text/html,application/xhtml+xml");
    await streamCompanyInsuranceDoc(res as never, { objectPath: "/objects/uploads/abc", fileName: "GL.pdf" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(String(res.sent)).toMatch(/Document unavailable/);
    expect(String(res.sent)).toMatch(/re-upload it from Settings/);
  });

  it("logs the resolved path + env so a not-found is diagnosable", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    getObjectEntityFile.mockRejectedValueOnce(
      new ObjectNotFoundError("/bucket/.private/uploads/abc"),
    );
    const res = makeRes("application/json");
    await streamCompanyInsuranceDoc(res as never, { objectPath: "/objects/uploads/abc", fileName: "GL.pdf" });
    const logged = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toMatch(/Insurance document not found in object storage/);
    expect(logged).toMatch(/\/bucket\/\.private\/uploads\/abc/);
    expect(logged).toMatch(/\/objects\/uploads\/abc/);
  });

  it("500s (not 404) on an unexpected storage error so it isn't mistaken for missing", async () => {
    getObjectEntityFile.mockRejectedValueOnce(new Error("sidecar timeout"));
    const res = makeRes("application/json");
    await streamCompanyInsuranceDoc(res as never, { objectPath: "/objects/uploads/abc", fileName: "GL.pdf" });
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: "Failed to load document" });
  });

  it("streams the object inline with metadata-derived headers on success", async () => {
    const stream = new EventEmitter() as EventEmitter & { pipe: (d: unknown) => void };
    stream.pipe = vi.fn();
    getObjectEntityFile.mockResolvedValueOnce({
      getMetadata: async () => [{ contentType: "application/pdf", size: 1234 }],
      createReadStream: () => stream,
    });
    const res = makeRes();
    await streamCompanyInsuranceDoc(res as never, { objectPath: "/objects/uploads/abc", fileName: "GL.pdf" });
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe('inline; filename="GL.pdf"');
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-length"]).toBe("1234");
    expect((stream.pipe as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(res);
  });
});
