import { describe, it, expect, afterEach } from "vitest";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";

describe("ObjectStorageService.getPrivateObjectDir", () => {
  const original = {
    dir: process.env.PRIVATE_OBJECT_DIR,
    bucket: process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID,
  };

  afterEach(() => {
    if (original.dir === undefined) delete process.env.PRIVATE_OBJECT_DIR;
    else process.env.PRIVATE_OBJECT_DIR = original.dir;
    if (original.bucket === undefined) delete process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    else process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = original.bucket;
  });

  it("prefers PRIVATE_OBJECT_DIR when set", () => {
    process.env.PRIVATE_OBJECT_DIR = "/explicit-bucket/.private";
    process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "fallback-bucket";
    expect(new ObjectStorageService().getPrivateObjectDir()).toBe("/explicit-bucket/.private");
  });

  it("falls back to <DEFAULT_OBJECT_STORAGE_BUCKET_ID>/.private when PRIVATE_OBJECT_DIR is unset", () => {
    delete process.env.PRIVATE_OBJECT_DIR;
    process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "fallback-bucket";
    expect(new ObjectStorageService().getPrivateObjectDir()).toBe("/fallback-bucket/.private");
  });

  it("throws when neither env var is available", () => {
    delete process.env.PRIVATE_OBJECT_DIR;
    delete process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
    expect(() => new ObjectStorageService().getPrivateObjectDir()).toThrow(/PRIVATE_OBJECT_DIR not set/);
  });
});

describe("ObjectNotFoundError", () => {
  it("carries the resolved path in its message and on the instance", () => {
    const err = new ObjectNotFoundError("/bucket/.private/uploads/abc");
    expect(err).toBeInstanceOf(ObjectNotFoundError);
    expect(err.resolvedPath).toBe("/bucket/.private/uploads/abc");
    expect(err.message).toContain("/bucket/.private/uploads/abc");
  });

  it("still works with no detail (back-compat)", () => {
    const err = new ObjectNotFoundError();
    expect(err).toBeInstanceOf(ObjectNotFoundError);
    expect(err.resolvedPath).toBeUndefined();
    expect(err.message).toBe("Object not found");
  });
});
