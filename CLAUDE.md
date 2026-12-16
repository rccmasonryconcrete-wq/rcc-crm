# RCC CRM (rcccrm.com)

pnpm monorepo: React + Vite frontend (`artifacts/masonry-crm`), Express API
(`artifacts/api-server`), Drizzle/Postgres schema (`lib/db`), generated API
client (`lib/api-client-react`, `lib/api-zod` from `lib/api-spec`).
See `replit.md` for the feature/route reference (written while on Replit).

## Rules
- Do NOT redesign the quote creator tools (`create-quote`, `edit-quote`,
  `view-quote` pages, calculators, quote PDF) — the owner is redesigning
  those himself. Branding/white-label fixes there are allowed (Dec 2026).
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
- File storage: `lib/s3Storage.ts` (S3/R2, on when `S3_BUCKET` is set) backs
  both `lib/googleDrive.ts` (job files; every folder fn takes `companyId`,
  files live under `companies/<id>/`) and `lib/objectStorage.ts`. Drive and
  Replit object storage remain only as the legacy fallback.
- Email: `lib/outlookClient.ts` sends through Resend when `RESEND_API_KEY` +
  `EMAIL_FROM_ADDRESS` are set (Outlook connector is the Replit fallback;
  marketing reply-detection needs Outlook). SMS: `TWILIO_*` env vars.
- AI: `ANTHROPIC_API_KEY`.

## Subscriptions (Stripe, Dec 2026)
- `lib/billing.ts` (rules), `routes/billing.ts` (status/checkout/portal/webhook),
  `middlewares/subscriptionGate.ts` (402 for lapsed companies; mounted in
  `routes/index.ts` after the public routers). Webhook is registered in
  `app.ts` before `express.json` (needs the raw body).
- $19/month, 14-day trial; `exempt` companies and `BILLING_EXEMPT_COMPANY_IDS`
  never pay. Nothing is enforced until `STRIPE_SECRET_KEY` is set.
- Frontend: `components/billing-gate.tsx` wraps the office router,
  `components/billing-card.tsx` lives in Settings.
