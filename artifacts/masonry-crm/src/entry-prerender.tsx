/**
 * Build-time prerender entry (SSG).
 *
 * Renders the public marketing landing page to an HTML string so the built
 * index.html ships with full content for search crawlers instead of an empty
 * <div id="root">. Built via `vite build --ssr` and consumed by
 * scripts/apply-prerender.mjs.
 *
 * Deliberately renders ONLY <Landing /> (not the full <App />): the app tree
 * pulls in auth/sessionStorage and other browser-only dependencies, while the
 * landing page is SSR-safe.
 */
import { renderToString } from "react-dom/server";
import { Router } from "wouter";
import Landing from "@/pages/landing";

export function render(): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  return renderToString(
    <Router base={base} ssrPath="/">
      <Landing />
    </Router>,
  );
}
