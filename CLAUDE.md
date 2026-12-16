# RCC CRM (rcccrm.com)

pnpm monorepo: React + Vite frontend (`artifacts/masonry-crm`), Express API
(`artifacts/api-server`), Drizzle/Postgres schema (`lib/db`), generated API
client (`lib/api-client-react`, `lib/api-zod` from `lib/api-spec`).
See `replit.md` for the feature/route reference (written while on Replit).

## Rules
- Do NOT change the quote creator tools (`create-quote`, `edit-quote`,
  `view-quote` pages and their components/routes) — the owner is redesigning
  those himself.
- Every query must stay scoped to the caller's company (`companyId`). Note:
  drizzle's `.where()` REPLACES earlier conditions — combine filters in one
  `and()` (see `routes/tenantScope.test.ts`).
- Admin-only routers must scope `router.use(requireAdmin)` to their own path
  (see `routes/adminGateScope.test.ts`).
- UI text goes through `t()` with keys in BOTH English and Spanish in
  `artifacts/masonry-crm/src/lib/i18n.tsx`.
- Owner-facing explanations in plain language; the owner is not a developer.

## Checks
- `pnpm install`, then `pnpm run typecheck`
- `pnpm --filter @workspace/api-server run test`
- `pnpm --filter @workspace/masonry-crm run test`

## Not in git (Replit-era secrets)
`.replit` (held admin recovery password hashes) and
`artifacts/api-server/companies.seed.json` are intentionally excluded.
Production config belongs in the host's environment variables.

## Hosting (moving off Replit, Dec 2026)
- Render web service defined in `render.yaml`: one service builds the
  frontend, then the API, and `node artifacts/api-server/dist/index.cjs`
  serves both (`app.ts` serves `artifacts/masonry-crm/dist/public` when
  present; see `frontendStatic.test.ts`).
- Database: Neon Postgres (`DATABASE_URL`).
- Still Replit-only and must be replaced before they work off Replit:
  Google Drive + Outlook + Twilio (via `@replit/connectors-sdk`),
  Replit object storage (`lib/objectStorage.ts`), Replit AI proxy env vars.
