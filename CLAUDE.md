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

## Setup checklist, client payments, AI project manager
- Settings live in `company_profiles`, not `companies`. Screens: `/setup`,
  `/project-manager`, and the client page `/portal/:token`.
- `lib/projectSteps.ts` decides where each project stands; the project manager
  (`lib/projectManager.ts`) and the client page both use it.
- Automatic emails claim a `pm_emails` row before sending. Keep that: it is
  what stops repeats.
- The AI only answers client chat. Facts in `pm_knowledge` reach clients only
  when `approved`, and never cross companies.
- Client payments are Stripe direct charges on the contractor's own account
  (`lib/connect.ts`), separate from the CRM subscription (`lib/billing.ts`).
- `project-manager.integration.test.ts` needs a real `DATABASE_URL`.

## Crew job folder and QuickBooks
- Crew portal is the assigned-jobs board plus the job folder
  (`components/crew-visit.tsx`, `routes/crew-visits.ts`). The owner wants
  nothing else there: no time clock, pay, or tax forms.
- Job pictures are stored in Postgres (`job_pictures`), shrunk to 1600px.
  Move them to file storage if the database gets large.
- Crew notes go to the contractor word for word. The client only gets the
  AI's rewrite (`writeClientUpdate`), or nothing if it isn't fit to send.
- QuickBooks (`lib/quickbooks.ts`) is a one-way copy. Keep the request ids:
  they stop a retry from making a second invoice or payment.
- `SESSION_SECRET` encrypts QuickBooks tokens and signs picture links;
  changing it makes contractors reconnect.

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
- Email goes through Resend when `RESEND_API_KEY` + `EMAIL_FROM` are set
  (`lib/outlookClient.ts`). Logos are stored in the database (`company_logos`).
- Still Replit-only and must be replaced before they work off Replit:
  Google Drive + Outlook inbox reading + Twilio (via `@replit/connectors-sdk`),
  Replit object storage (`lib/objectStorage.ts`), Replit AI proxy env vars.
