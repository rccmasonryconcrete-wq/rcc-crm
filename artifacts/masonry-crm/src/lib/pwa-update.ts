// ---------------------------------------------------------------------------
// PWA update watcher (Task #591).
// ---------------------------------------------------------------------------
// The app is installable (vite-plugin-pwa service worker), which means phones
// and browsers keep serving the precached old bundle after a publish until
// the app is fully closed and reopened. This module switches the update flow
// to "prompt": the new service worker downloads in the background and WAITS;
// we surface a banner (see components/pwa-update-banner.tsx) and only when
// the user taps "Update" do we tell the worker to take over and reload the
// page — exactly once, via the plugin's built-in controllerchange handling.
//
// To make sure a newly published version is noticed quickly (not just at
// first page load), we also re-check for updates on a timer and whenever the
// tab/app becomes visible again.
//
// Singleton by design: React StrictMode double-mounts and banner remounts
// must never register the service worker twice.
// ---------------------------------------------------------------------------
import { registerSW } from "virtual:pwa-register";

export const UPDATE_CHECK_INTERVAL_MS = 60_000;

type Listener = () => void;

// Migration note: clients installed while the app used registerType
// "autoUpdate" run a page-side register script with NO reload logic
// (verified against the previously published bundle), and the new
// prompt-mode worker waits for an explicit message before activating.
// So already-installed apps get exactly one last old-style update (they
// pick up this build after being fully closed once, as before) and are
// prompted for every publish after that — never auto-reloaded.

let started = false;
let checksAttached = false;
let updateReady = false;
let applyFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
const listeners = new Set<Listener>();

function notify() {
  for (const listener of Array.from(listeners)) listener();
}

/** Whether a freshly downloaded version is waiting to be applied. */
export function isPwaUpdateReady(): boolean {
  return updateReady;
}

/**
 * Register the service worker (once) and start watching for new versions.
 * Safe to call multiple times and in non-browser / no-SW environments.
 */
export function startPwaUpdateWatcher(): void {
  if (started) return;
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  started = true;

  applyFn = registerSW({
    onNeedRefresh() {
      updateReady = true;
      notify();
    },
    onRegisteredSW(_swUrl, registration) {
      // Guard: the plugin should only invoke this once, but the interval and
      // visibility listener live for the whole app lifetime, so make double
      // invocation structurally impossible rather than assumed.
      if (!registration || checksAttached) return;
      checksAttached = true;
      const check = () => {
        // update() rejects on flaky networks — never let that surface.
        void registration.update().catch(() => {});
      };
      window.setInterval(check, UPDATE_CHECK_INTERVAL_MS);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") check();
      });
    },
  });
}

/**
 * Subscribe to "an update is ready" notifications. Starts the watcher on
 * first use. Returns an unsubscribe function (useSyncExternalStore shape).
 */
export function subscribeToPwaUpdate(listener: Listener): () => void {
  listeners.add(listener);
  startPwaUpdateWatcher();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Apply the waiting update: the new service worker takes control and the
 * page reloads once. No-op when no update is waiting.
 */
export async function applyPwaUpdate(): Promise<void> {
  if (!applyFn) return;
  await applyFn(true);
}
