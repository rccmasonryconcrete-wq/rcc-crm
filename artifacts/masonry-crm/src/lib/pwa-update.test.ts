// Tests for the PWA update watcher (Task #591).
//
// `virtual:pwa-register` is aliased to a stub in vitest.config.ts; here we
// mock it so we can drive the plugin callbacks (onNeedRefresh /
// onRegisteredSW) ourselves. The module under test is a singleton, so each
// test re-imports it with a fresh module registry.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Module-scope stable mock fns (fresh vi.fn per factory call breaks reuse).
const updateSW = vi.fn(async (_reload?: boolean) => {});
type RegisterOptions = {
  onNeedRefresh?: () => void;
  onRegisteredSW?: (url: string, reg: unknown) => void;
};
let capturedOptions: RegisterOptions | undefined;
const registerSW = vi.fn((options?: RegisterOptions) => {
  capturedOptions = options;
  return updateSW;
});

vi.mock("virtual:pwa-register", () => ({ registerSW }));

async function loadModule() {
  vi.resetModules();
  return await import("./pwa-update");
}

function fakeRegistration() {
  return { update: vi.fn(async () => {}) };
}

describe("pwa-update watcher", () => {
  beforeEach(() => {
    capturedOptions = undefined;
    updateSW.mockClear();
    registerSW.mockClear();
    // jsdom has no serviceWorker; the watcher guards on its presence.
    Object.defineProperty(navigator, "serviceWorker", {
      value: {},
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  });

  it("registers the service worker exactly once across subscribers", async () => {
    const mod = await loadModule();
    const unsub1 = mod.subscribeToPwaUpdate(() => {});
    const unsub2 = mod.subscribeToPwaUpdate(() => {});
    expect(registerSW).toHaveBeenCalledTimes(1);
    unsub1();
    unsub2();
  });

  it("does not register when service workers are unsupported", async () => {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    const mod = await loadModule();
    mod.subscribeToPwaUpdate(() => {});
    expect(registerSW).not.toHaveBeenCalled();
    // applying with no registration is a harmless no-op
    await expect(mod.applyPwaUpdate()).resolves.toBeUndefined();
    expect(updateSW).not.toHaveBeenCalled();
  });

  it("flips to ready and notifies subscribers when a new version is waiting", async () => {
    const mod = await loadModule();
    const listener = vi.fn();
    mod.subscribeToPwaUpdate(listener);
    expect(mod.isPwaUpdateReady()).toBe(false);

    capturedOptions?.onNeedRefresh?.();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(mod.isPwaUpdateReady()).toBe(true);
  });

  it("stops notifying after unsubscribe", async () => {
    const mod = await loadModule();
    const listener = vi.fn();
    const unsub = mod.subscribeToPwaUpdate(listener);
    unsub();
    capturedOptions?.onNeedRefresh?.();
    expect(listener).not.toHaveBeenCalled();
  });

  it("applyPwaUpdate asks the plugin to reload the page (once)", async () => {
    const mod = await loadModule();
    mod.subscribeToPwaUpdate(() => {});
    await mod.applyPwaUpdate();
    expect(updateSW).toHaveBeenCalledTimes(1);
    expect(updateSW).toHaveBeenCalledWith(true);
  });

  it("re-checks for updates on an interval", async () => {
    vi.useFakeTimers();
    const mod = await loadModule();
    mod.subscribeToPwaUpdate(() => {});
    const reg = fakeRegistration();
    capturedOptions?.onRegisteredSW?.("sw.js", reg);

    expect(reg.update).not.toHaveBeenCalled();
    vi.advanceTimersByTime(mod.UPDATE_CHECK_INTERVAL_MS);
    expect(reg.update).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(mod.UPDATE_CHECK_INTERVAL_MS * 2);
    expect(reg.update).toHaveBeenCalledTimes(3);
  });

  it("re-checks for updates when the app becomes visible again", async () => {
    const mod = await loadModule();
    mod.subscribeToPwaUpdate(() => {});
    const reg = fakeRegistration();
    capturedOptions?.onRegisteredSW?.("sw.js", reg);

    document.dispatchEvent(new Event("visibilitychange"));
    // jsdom documents report "visible"
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it("survives a rejecting registration.update() without unhandled errors", async () => {
    vi.useFakeTimers();
    const mod = await loadModule();
    mod.subscribeToPwaUpdate(() => {});
    const reg = { update: vi.fn(() => Promise.reject(new Error("offline"))) };
    capturedOptions?.onRegisteredSW?.("sw.js", reg);
    vi.advanceTimersByTime(mod.UPDATE_CHECK_INTERVAL_MS);
    expect(reg.update).toHaveBeenCalledTimes(1);
    // flush the rejected promise; test fails on unhandled rejection if not caught
    await vi.advanceTimersByTimeAsync(0);
  });
});
