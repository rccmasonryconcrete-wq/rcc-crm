import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import healthRouter from "./health";
import clientsRouter from "./clients";
import jobsRouter from "./jobs";
import estimatesRouter from "./estimates";
import invoicesRouter from "./invoices";
import materialsRouter from "./materials";
import scheduleRouter from "./schedule";
import dashboardRouter from "./dashboard";
import leadsRouter from "./leads";
import portalRouter from "./portal";
import workersRouter from "./workers";
import expensesRouter from "./expenses";
import photosRouter from "./photos";
import bookkeepingRouter from "./bookkeeping";
import depositAllocationsRouter from "./deposit-allocations";
import jobDepositsRouter from "./job-deposits";
import workerPortalRouter from "./worker-portal";
import remindersRouter from "./reminders";
import accountingRouter from "./accounting";
import taxInfoRouter from "./tax-info";
import authRouter from "./auth";
import applicationsRouter from "./applications";
import { signingPublicRouter, signingPrivateRouter } from "./signing";
import { requestInfoPublicRouter, requestInfoPrivateRouter } from "./request-info";
import { intakePublicRouter } from "./intake";
import { platUploadPublicRouter } from "./plat-upload";
import aiRouter from "./ai";
import documentsRouter from "./documents";
import driveFilesRouter from "./drive-files";
import notificationsRouter from "./notifications";
import permitsRouter from "./permits";
import rtpRouter from "./rtp";
import adminBackfillRouter from "./admin-backfill";
import auditLogRouter from "./audit-log";
import payrollRouter from "./payroll";
import timesheetsRouter from "./timesheets";
import certifiedPayrollRouter from "./certified-payroll";
import marketingRouter from "./marketing";
import brandingRouter from "./branding";
import jobRequestsRouter from "./job-requests";
import billingRouter, { requireActiveSubscription } from "./billing";
import crewVisitsRouter from "./crew-visits";
import quickbooksRouter from "./quickbooks";
import onboardingRouter from "./onboarding";
import connectRouter from "./connect";
import { projectManagerPublicRouter, projectManagerRouter } from "./project-manager";
import invoiceFolderRouter, { invoiceFolderRewriteMiddleware } from "./invoice-folder";

const router: IRouter = Router();

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated()) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

router.use(healthRouter);
router.use(authRouter);
router.use(portalRouter);
router.use(workerPortalRouter);
router.use(crewVisitsRouter);
router.use(applicationsRouter);
router.use(signingPublicRouter);
router.use(requestInfoPublicRouter);
router.use(intakePublicRouter);
router.use(projectManagerPublicRouter);
router.use(platUploadPublicRouter);
router.use(driveFilesRouter);
router.use(brandingRouter);

// aiRouter sits BEFORE the shared requireAuth so it can run its own
// self-contained auth (admin session OR active worker token with an
// admin-capable role). Keeping it here guarantees foremen / project
// managers can use AI features even in transport edge cases where the
// global authMiddleware didn't set req.user. See ai.ts for the gate.
router.use(aiRouter);

router.use(requireAuth);

// Billing pages stay reachable for locked-out companies; everything after
// the subscription gate needs an active (or trialing / retrying) plan once
// Stripe billing is switched on.
router.use(billingRouter);
// The setup checklist is where a brand-new contractor starts, so it opens
// before the trial does.
router.use(onboardingRouter);
router.use(requireActiveSubscription);

router.use(connectRouter);
router.use(quickbooksRouter);
router.use(projectManagerRouter);
router.use(signingPrivateRouter);
router.use(requestInfoPrivateRouter);


router.use(clientsRouter);
// Invoice folder: GET /invoices/:id/folder + URL-rewrite middleware that
// turns invoice-scoped photo/document/expense calls into job-scoped ones
// so the existing handlers (and their optimistic-concurrency contract)
// serve both surfaces. The rewrite must run BEFORE jobsRouter/photosRouter
// /documentsRouter/expensesRouter so the rewritten URL is matched by them.
router.use(invoiceFolderRouter);
router.use(invoiceFolderRewriteMiddleware);
router.use(jobsRouter);
router.use(estimatesRouter);
router.use(invoicesRouter);
router.use(materialsRouter);
router.use(scheduleRouter);
router.use(dashboardRouter);
router.use(leadsRouter);
router.use(workersRouter);
router.use(jobRequestsRouter);
router.use(expensesRouter);
router.use(photosRouter);
router.use(bookkeepingRouter);
router.use(depositAllocationsRouter);
router.use(jobDepositsRouter);
router.use(remindersRouter);
router.use(accountingRouter);
router.use(taxInfoRouter);
router.use(documentsRouter);
router.use(notificationsRouter);
router.use(permitsRouter);
router.use(rtpRouter);
router.use(adminBackfillRouter);
router.use(auditLogRouter);
router.use(payrollRouter);
router.use(timesheetsRouter);
router.use(certifiedPayrollRouter);
router.use(marketingRouter);

export default router;
