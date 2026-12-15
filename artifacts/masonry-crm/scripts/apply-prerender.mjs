/**
 * Injects the prerendered landing-page HTML into dist/public/index.html.
 *
 * Runs as the last step of `pnpm --filter @workspace/masonry-crm run build`:
 *   1. vite build                         -> dist/public (client bundle)
 *   2. vite build --ssr entry-prerender   -> dist/prerender (node module)
 *   3. this script                        -> renders + injects into index.html
 *
 * Note: the service-worker precache manifest is generated before this
 * injection, so the recorded revision hash for index.html predates the
 * injected content. That is harmless — the SW caches whatever it fetches at
 * install time, and the hashed asset references change on every build.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = path.join(root, "dist/prerender/entry-prerender.js");
const indexPath = path.join(root, "dist/public/index.html");

const { render } = await import(pathToFileURL(entryPath).href);
const appHtml = render();

if (!appHtml || !appHtml.includes("Masonry")) {
  throw new Error("Prerender produced unexpected/empty HTML — aborting.");
}

const marker = '<div id="root"></div>';
const html = await readFile(indexPath, "utf8");
if (!html.includes(marker)) {
  throw new Error(`Could not find ${marker} in dist/public/index.html`);
}
await writeFile(
  indexPath,
  html.replace(marker, `<div id="root">${appHtml}</div>`),
);
console.log("Prerendered landing page injected into dist/public/index.html");
