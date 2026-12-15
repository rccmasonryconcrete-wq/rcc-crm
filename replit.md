# Masonry & Concrete CRM

## Overview

A full-stack CRM tailored for masonry and concrete contractors. Inspired by Jobber but with trade-specific features like concrete mix tracking, sq footage, yards estimation, job phases, and material inventory.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **Frontend**: React + Vite (artifacts/masonry-crm)
- **API framework**: Express 5 (artifacts/api-server)
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)
- **PWA**: vite-plugin-pwa (Workbox service worker, manifest, install prompt)
- **Charts**: Recharts
- **Forms**: react-hook-form + @hookform/resolvers
- **Authentication**: Per-user email + password login (scrypt-hashed, rate-limited; anonymous sessions)
- **Payments**: Square (planned — Stripe removed)

## Structure

```text
artifacts-monorepo/
├── artifacts/
│   ├── masonry-crm/        # React + Vite frontend (preview at /)
│   └── api-server/         # Express API server (at /api)
├── lib/
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   ├── replit-auth-web/    # useAuth() React hook for browser auth
│   └── db/                 # Drizzle ORM schema + DB connection
│       └── src/schema/
│           ├── clients.ts
│           ├── jobs.ts
│           ├── estimates.ts
│           ├── invoices.ts
│           ├── materials.ts
│           ├── schedule.ts
│           ├── users.ts    # Auth users table
│           └── sessions.ts # Auth sessions table
├── scripts/
│   └── src/seed.ts         # Seeds DB with sample masonry data
```

## CRM Features

- **Dashboard**: KPIs, jobs by status chart, upcoming schedule, recent jobs, drafts tab (customer request submissions), "Send Req" link generator
- **Lead Pipeline**: Kanban board (New→Contacted→Site Visit→Proposal Sent→Negotiating→Won/Lost), auto-purge after 30 days, lead-to-client conversion (auto-creates client + optional estimate/invoice when moved to Won)
- **Clients**: Full CRUD, job count + total value summary, "Copy Portal Link" button per client
- **Client Portal**: Shareable token-based URL (`/portal/:token`) — welcome page, invoices with expand/pay, deposit schedule milestones, schedule-a-job form, e-signature (type or draw)
- **Jobs**: Trade-specific fields — job type (concrete/masonry/stamped/pavers/block/repair), phase (prep/pour/cure/finish/cleanup), concrete mix (3000/4000/5000psi/fiber), sq footage, depth, estimated yards, crew; **Job Folder** with 3 tabs: Pictures (before/after photos), Documents (permits, signed quotes, surveys, drawings, receipts, contracts), Expenses (with receipt attachments)
- **Estimates**: Line items, tax rate, statuses (draft/sent/approved/declined)
- **Invoices**: Line items, amount paid, balance, statuses (draft/sent/partial/paid/overdue), deposit schedule (25%/50%/25% milestones), file attachments with e-signature support
- **Materials**: Inventory by category (concrete/block/rebar/mortar/pavers/aggregate/tools)
- **Schedule**: Calendar entries linked to jobs, with crew and time

## API Routes

All routes mounted at `/api`:
- `GET/POST /clients`, `GET/PUT/DELETE /clients/:id`, `POST /clients/:id/restore`. `DELETE` is a **soft delete**: it stamps `deleted_at` and clears `portal_token`, leaving the row in place so historical jobs/invoices/leads still resolve. The default list hides soft-deleted rows; pass `?includeDeleted=only` for the admin "Show deleted clients" view (or `?includeDeleted=1` for both). `POST /clients/:id/restore` clears `deleted_at` and re-issues a portal token.
- `GET/POST /jobs`, `GET/PUT/DELETE /jobs/:id`
- `GET/POST /jobs/:id/documents`, `DELETE /jobs/:id/documents/:docId`, `POST /jobs/:id/documents/upload` (multipart)
- `POST /jobs/:id/photos/upload` (multipart → Google Drive), `GET/POST/DELETE /jobs/:id/photos`
- `GET/POST /jobs/:id/expenses`, `DELETE /jobs/:id/expenses/:id` — POST is multipart with optional file (uploads receipt to Google Drive atomically with the expense create) or JSON without a file
- `GET /drive/files/:fileId` (proxy serves files from Google Drive)
- `GET/POST /estimates`, `GET/PUT/DELETE /estimates/:id`
- `GET/POST /invoices`, `GET/PUT /invoices/:id`
- `GET/POST /materials`, `PUT/DELETE /materials/:id`
- `GET/POST /schedule`, `PUT/DELETE /schedule/:id`
- `POST /leads/:id/convert` (creates client + optional estimate/invoice, moves to Won)
- `PUT /leads/:id/assign` admin-only — assign or unassign a worker (employee) to a `scheduled` lead. Body: `{ workerId: number | null }`. Validates worker belongs to same company and is active.
- `GET /worker-portal/leads` — worker-token authed; returns scheduled leads where `assignedWorkerId == current worker`. Pricing fields (`estimatedValue`) are deliberately omitted.
- `GET /dashboard`

## Authentication & Multi-Company

**Per-User Credentials**: Admins each have a personal email + password account (`users` table, `companyId` column, scrypt-hashed `passwordHash`). Workers sign in to the Worker Portal with their email + personal password (`workers.passwordHash`); on first login they redeem a high-entropy one-time setup code (`workers.setupCodeHash`, scrypt) that the admin was shown once when creating the worker (or via "Reset Credentials" on the Workers screen). The code is consumed atomically when the password is set. Admin registration setup codes (`companies.adminSetupCodeHash`) are likewise consumed on first use. All login/setup endpoints are rate-limited (5 failures per 15 min → 15-min lockout).

**Companies Table** (`lib/db/src/schema/companies.ts`):
- `id`, `name`, `adminSetupCodeHash` (hashed one-time code — the pre-migration admin PIN — for self-registering the first personal admin accounts), `createdAt`
- All 18 data tables have a `companyId` foreign key for data isolation
- Default company: "RCC Masonry" (company_id=1). Setup codes are seeded (hashed) at startup from a gitignored `artifacts/api-server/companies.seed.json` (see `companies.seed.example.json`; its `adminPin` field is the setup code).

1. **Stage 1 - Portal Selection**
   - Landing page shows portal chooser: Admin Portal, Employee Portal, New Employee, or New Company
   - Anonymous session auto-created on first visit
   - Portal choice stored in `sessionStorage`

2. **Stage 2 - Credential Login**
   - `POST /api/auth/login` verifies admin email + password (scrypt) and resolves the company
   - Session stores `pinVerified`, `verifiedPortal` (always `"admin"`), `companyId`, `companyName`, `adminUserId`, `adminEmail`
   - First-time admins use `POST /api/auth/register-admin` with company + setup code to create their account
   - Choosing "Employee Portal" routes to the Worker Portal email + password login (409 `setupRequired` → first-login password setup via `POST /api/worker-portal/setup-password`)
   - All subsequent API calls scoped to the authenticated company

**Auth Endpoints:**
- `POST /api/auth/session` creates anonymous session
- `GET /api/auth/user` returns session status (pinVerified, verifiedPortal, companyId, companyName)
- `POST /api/auth/login` admin email + password login (rate-limited)
- `POST /api/auth/register-admin` one-time admin self-registration via setup code
- `POST /api/auth/logout` clears session
- `GET /api/auth/companies` lists all companies
- `POST /api/auth/companies` creates a new company + first admin account (`{name, adminEmail, adminPassword}`)

**Data Isolation:**
- Every API route filters by `companyId` from `req.user.companyId`
- Public routes (portal, signing, request-info) derive `companyId` from related records
- Worker portal derives `companyId` from the authenticated worker's record
- Settings page (`/settings`) allows creating new companies (admin-only)
- "New Company" option on portal chooser allows pre-auth company creation

**Access Levels:**
- **No portal selected**: Portal chooser
- **Apply selected**: Employee application form (with company selector if multiple companies exist)
- **Setup selected**: Create new company form (pre-auth; chooses first admin email/password)
- **Admin signed in**: Full CRM admin (company-scoped)
- **Worker signed in**: Worker Dashboard only (company-scoped)

**Public Routes:**
- `/healthz`, `/auth/*`
- `/portal/*` (client portals), `/worker-portal/*` (worker login)
- `/request-info/:token` (customer request form — public, no auth). Submission creates a **draft** estimate only (status="draft", notes._customerRequest=true) and stashes the submitter's contact fields (submittedFirstName/Last/Email/Phone/Address) in the estimate notes. The submission appears in the Dashboard's Drafts section and is **not** in the New Leads pipeline until an admin clicks Publish (`POST /api/estimates/:id/publish`), which flips status→pending and creates the lead with stage="new" using the submitted contact values (preferred over any deduped client row).

**Admin Routes (require auth + admin PIN):**
- `/`, `/clients`, `/jobs`, `/estimates`, `/invoices`, `/applications`, `/settings`, etc.

## Database

PostgreSQL via Replit's built-in DB. Tables: companies, clients, jobs, estimates, invoices, materials, schedule, users, sessions, employee_applications, job_documents, job_photos, job_expenses, leads, request_tokens, signing_tokens, pl_reports, balance_sheets, deposit_allocations, lead_contracts. All data tables have `companyId` for multi-tenant isolation.

## File Storage

**Google Drive Integration** (via Replit Connectors SDK / `@replit/connectors-sdk`):
- All file uploads (photos, documents, receipts) go through the API server as multipart form data → uploaded to Google Drive
- Files stored in Google Drive under "RCC" folder → per-job subfolder named "RCC#<number>" (or job title if no RCC#)
- All search bars accept either the customer's name OR the lead RCC# (e.g. "RCC#4391", "rcc 4391", or "4391"). Backend endpoints `/api/invoices`, `/api/bookkeeping`, and `/accounting/tax-info` attach `leadRccNumber` to each row via a scalar subquery (most-recent lead per client), and `/api/clients?search=` matches the search against the linked lead's RCC# with normalization on both sides.
- DB columns: `driveFileId` on `job_photos`, `job_documents`; `receiptDriveFileId` on `job_expenses`
- Serving: `GET /api/drive/files/:fileId` proxies download from Google Drive
- Old `objectPath` columns kept for backward compatibility with existing data
- Drive service: `artifacts/api-server/src/lib/googleDrive.ts`

## Concurrency Control

**Quote (estimate) updates use mandatory optimistic concurrency.**

`PUT /api/estimates/:id` requires an `expectedUpdatedAt` field in the request body — the ISO timestamp the client last fetched for that quote. The server rejects requests that omit it with `400 { error: "expectedUpdatedAt is required" }` and rejects stale writes with `409 { code: "stale_write", current: { updatedAt } }`. This prevents two admins from silently overwriting each other while editing the same quote.

**Rollout note for external integrations:** Any external script, automation, or third-party client that calls `PUT /api/estimates/:id` MUST include `expectedUpdatedAt` (string, ISO timestamp) in the JSON body, sourced from a fresh `GET /api/estimates/:id`. Requests without it are rejected with HTTP 400; on HTTP 409 the integration must re-fetch and retry. As of this writing the only callers are the in-app Edit Quote and View Quote pages — there are no known external integrations hitting this endpoint.

## Lead Pipeline Integrity

**Lead → Scheduled transition** (`PUT /api/leads/:id` with `stage="scheduled"`) is wrapped in a single DB transaction with a `SELECT ... FOR UPDATE` row lock. This guarantees: (1) duplicate jobs / schedule entries cannot be created by concurrent requests, and (2) a partial failure rolls back every related write (schedule entry, client backfill, job insert, estimate approval, lead update). External Google Drive uploads (folder creation + quote PDF) are deferred until after the transaction commits so they cannot poison the database state.

**Job listing** (`GET /api/jobs`) uses a `LEFT JOIN` to the leads table without a stage filter. Jobs remain visible even when the originating lead has drifted away from `"scheduled"` (e.g. manually moved back to `"new"`, completed, or never had a matching lead at all after backfill). The `leadId` / `leadAssignedWorkerId` fields are deterministic via dedup on `desc(leads.updatedAt)`.

**Auto-purge of expired leads** (`purgeExpiredLeads`) only deletes leads whose stage is `"new"` and whose `autoRemoveAt` has passed. This invariant is enforced in the SQL `WHERE` clause AND validated post-delete with a runtime assertion that logs loudly if any non-`"new"` lead is ever removed (regression detection if the filter is later weakened).

**Signed quote → lead advancement** (in `POST /api/signing/:token/sign` for `documentType="estimate"`): if the precise rcc-number match finds nothing AND the client has multiple `"new"` leads (ambiguous case), no auto-advance happens and a `lead_advance_ambiguous` notification is created so a human can move the right lead manually.

Seed data: `pnpm --filter @workspace/scripts run seed`
Push schema: `pnpm --filter @workspace/db run push`
Codegen: `pnpm --filter @workspace/api-spec run codegen` (runs orval, then `lib/api-spec/scripts/sync-api-zod-index.mjs` which auto-generates `lib/api-zod/src/index.ts` so name clashes between the zod and types barrels — e.g. any new request body — are resolved without hand-editing).
