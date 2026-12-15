# Production prerender verification — 2026-08-17

Task: confirm Google (and any no-JS fetcher) sees the prerendered home page after publishing.

Deployment checked: `https://rcccrm.com` (autoscale, public, current build successful; also served at `https://masonry-crm.replit.app`).

## Method

Plain `curl` (no JavaScript execution) of the production home page, saved and grepped for the
content that `scripts/apply-prerender.mjs` injects into `dist/public/index.html` at build time.

```
curl -s https://rcccrm.com/          # 200, 52,365 bytes
curl -s https://rcccrm.com/robots.txt
curl -s https://rcccrm.com/sitemap.xml
```

## Results

| Check | Result |
| --- | --- |
| `<div id="root">` contains prerendered markup (not empty) | PASS |
| Hero `<h1>` "The CRM Built for Masonry and Concrete Contractors" | PASS |
| Feature grid: AI Trade Calculators | PASS |
| Feature grid: E-Signature Quotes | PASS |
| Feature grid: Ready-to-Proceed Pipeline | PASS |
| Feature grid: Drag-and-Drop Scheduling | PASS |
| Feature grid: Automated Financials | PASS |
| Feature grid: Payroll, Bookkeeping &amp; P&amp;L | PASS |
| FAQ: "What trades is RCC CRM built for?" | PASS |
| FAQ: "Can clients sign quotes from their phone?" | PASS |
| FAQ: "Does it handle deposits and invoicing?" | PASS |
| FAQ: "Is there a Spanish version for my crew?" | PASS |
| FAQ: "Does it replace my bookkeeping spreadsheets?" | PASS |
| `<link rel="canonical" href="https://rcccrm.com/">` | PASS |
| robots.txt allows all and points to `https://rcccrm.com/sitemap.xml` | PASS |
| sitemap.xml lists `https://rcccrm.com/` | PASS |

All 5 FAQ questions, all 6 feature titles, and the hero h1 are present in the raw HTML served to a
JavaScript-free fetch, so search-engine crawlers index the full landing content. robots.txt,
sitemap.xml, and the canonical tag all reference the live production domain.

Google Search Console URL inspection (optional in the task) was not run — it requires interactive
access to the owner's GSC account; the raw-HTML check above covers what GSC's render would show.
