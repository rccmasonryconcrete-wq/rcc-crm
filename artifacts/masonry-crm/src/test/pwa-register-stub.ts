// Vitest stand-in for the `virtual:pwa-register` module that vite-plugin-pwa
// provides at build time (the plugin isn't loaded in vitest.config.ts, so the
// virtual id wouldn't resolve otherwise — see the resolve.alias entry there).
// Tests that care about the behavior mock this module; this default is a
// harmless no-op.
export function registerSW(
  _options?: unknown,
): (reloadPage?: boolean) => Promise<void> {
  return async () => {};
}
