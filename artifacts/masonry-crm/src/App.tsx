import { useState, useEffect } from "react";
import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Layout } from "@/components/layout";
import NotFound from "@/pages/not-found";
import { useAuthContext, AuthProvider } from "@/components/auth-provider";
import { LanguageProvider } from "@/lib/i18n";
import { PWAInstallPrompt } from "@/components/pwa-install-prompt";
import { PwaUpdateBanner } from "@/components/pwa-update-banner";
import { PullToRefresh } from "@/components/pull-to-refresh";
import PinLogin from "@/pages/pin-login";
import PortalChooser from "@/pages/portal-chooser";
import WorkerPortal from "@/pages/worker-portal";

import Dashboard from "@/pages/dashboard";
import Clients from "@/pages/clients";
import Jobs from "@/pages/jobs";
import JobFolder from "@/pages/job-folder";
import Estimates from "@/pages/estimates";
import RtpLeads from "@/pages/rtp-leads";
import Invoices from "@/pages/invoices";
import InvoiceFolder from "@/pages/invoice-folder";

import Schedule from "@/pages/schedule";
import Portal from "@/pages/portal";
import Workers from "@/pages/workers";
import Bookkeeping from "@/pages/bookkeeping";
import WorkerPortalLogin from "@/pages/worker-portal";
import WorkerDashboard from "@/pages/worker-dashboard";
import WorkerLeadDetail from "@/pages/worker-lead-detail";
import WorkerMyJobs from "@/pages/worker-my-jobs";
import WorkerJobFolder from "@/pages/worker-job-folder";
import WorkerOpenJobs from "@/pages/worker-open-jobs";
import WorkerOpenJobDetail from "@/pages/worker-open-job-detail";
import WorkerImportantTasks from "@/pages/worker-important-tasks";
import WorkerPMCalendar from "@/pages/worker-pm-calendar";
import WorkerPMClients from "@/pages/worker-pm-clients";
import WorkerPMOperations from "@/pages/worker-pm-operations";
import WorkerPMWorkers from "@/pages/worker-pm-workers";
import Reminders from "@/pages/reminders";
import PlReports from "@/pages/pl-reports";
import PayrollTab from "@/pages/payroll-tab";
import TimesheetsPage from "@/pages/timesheets";
import TaxInformation from "@/pages/tax-information";
import EmployeeApply from "@/pages/employee-apply";
import CreateCompany from "@/pages/create-company";
import Operations from "@/pages/operations";
import CreateQuote from "@/pages/create-quote";
import EditQuote from "@/pages/edit-quote";
import ViewQuote from "@/pages/view-quote";
import SignDocument from "@/pages/sign-document";
import PlatUpload from "@/pages/plat-upload";
import AcceptInvite from "@/pages/accept-invite";
import ResetPassword from "@/pages/reset-password";
import RequestInfo from "@/pages/request-info";
import Intake from "@/pages/intake";
import Settings from "@/pages/settings";
import AuditLog from "@/pages/audit-log";
import Marketing from "@/pages/marketing";
import JobRequests from "@/pages/job-requests";
import Landing from "@/pages/landing";
import Setup from "@/pages/setup";
import ProjectManager from "@/pages/project-manager";
import { SetupBanner } from "@/components/setup-banner";
import Billing, { useBillingStatus } from "@/pages/billing";

function RedirectTo({ to }: { to: string }) {
  const [, setLocation] = useLocation();
  useEffect(() => { setLocation(to, { replace: true }); }, [to, setLocation]);
  return null;
}

function ScrollToTop() {
  const [location] = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [location]);
  return null;
}

// Install once: attach `Authorization: Bearer ${workerToken}` to /api/*
// requests only when the active session is a PM/foreman in the worker
// portal. Gating on portalChoice + workerRole — not just the presence
// of a workerToken — prevents an admin who shares the browser (and may
// have a stale worker token from a previous session) from having their
// admin API traffic re-authenticated as a worker. /api/auth/* is always
// excluded so the admin login lifecycle is never touched. The wrapper
// also injects nothing for member workers, so the existing
// requireWorkerPM checks on /api/worker-portal/* keep authenticating
// the bearer themselves.
const PM_ROLE_VALUES = new Set(["foreman", "project_manager"]);
type FetchPatchedWindow = Window & { __rccFetchPatched?: true };
if (typeof window !== "undefined") {
  const w = window as FetchPatchedWindow;
  if (!w.__rccFetchPatched) {
    w.__rccFetchPatched = true;
    const origFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const ls = typeof localStorage !== "undefined" ? localStorage : null;
      const ss = typeof sessionStorage !== "undefined" ? sessionStorage : null;
      if (!ls || !ss) return origFetch(input, init);
      const token = ls.getItem("workerToken");
      const role = ls.getItem("workerRole");
      // portalChoice lives in sessionStorage (per-tab); see auth-provider.
      const portalChoice = ss.getItem("portalChoice");
      if (!token || !role || !PM_ROLE_VALUES.has(role) || portalChoice !== "employee") {
        return origFetch(input, init);
      }
      let urlStr = "";
      if (typeof input === "string") urlStr = input;
      else if (input instanceof URL) urlStr = input.toString();
      else if (typeof Request !== "undefined" && input instanceof Request) urlStr = input.url;
      if (!urlStr.includes("/api/")) return origFetch(input, init);
      if (/\/api\/auth(\/|$|\?)/.test(urlStr)) return origFetch(input, init);
      const headers = new Headers(
        init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),
      );
      if (!headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
      return origFetch(input, { ...init, headers });
    };
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 1000 * 60 * 5,
    }
  }
});

// When subscription billing is on and this company's plan isn't active,
// show the Billing page instead of the app (the API refuses the other
// office endpoints anyway). Billing-exempt companies never see this.
function BillingGate({ children }: { children: React.ReactNode }) {
  const { data } = useBillingStatus();
  const [location] = useLocation();
  if (data && data.enabled && !data.hasAccess && location !== "/billing" && location !== "/setup") {
    return <Billing locked />;
  }
  return <>{children}</>;
}

function AdminRouter({ isPm = false }: { isPm?: boolean }) {
  // PMs / foremen share the admin router but lose access to Accounting
  // (Bookkeeping, P&L Reports, Payroll, Tax Information), Workers, and
  // the Audit Log. The routes are entirely unmounted for them so a
  // URL-bar visit falls through to NotFound — they're not just hidden
  // from the sidebar. The matching API endpoints are also gated by
  // requireAdmin on the server.
  return (
    <Layout mode={isPm ? "foreman" : "admin"}>
      <BillingGate>
      {!isPm && <SetupBanner />}
      <Switch>
        <Route path="/" component={Dashboard} />
        <Route path="/billing">{() => <Billing />}</Route>
        {!isPm && <Route path="/setup" component={Setup} />}
        <Route path="/project-manager" component={ProjectManager} />
        <Route path="/operations" component={Operations} />
        <Route path="/clients" component={Clients} />
        <Route path="/jobs">{() => <Jobs mode="scheduled" />}</Route>
        <Route path="/in-progress">{() => <Jobs mode="in-progress" />}</Route>
        {/* The Completed page was retired — completed leads hand off to
            invoicing, so old bookmarks land on Invoices instead. */}
        <Route path="/completed">{() => <RedirectTo to="/invoices" />}</Route>
        <Route path="/jobs/:jobId/folder" component={JobFolder} />
        <Route path="/jobs/:jobId/expenses">
          {(p) => <RedirectTo to={`/jobs/${p.jobId}/folder`} />}
        </Route>
        <Route path="/jobs/:jobId">
          {(p) => <RedirectTo to={`/jobs/${p.jobId}/folder`} />}
        </Route>
        <Route path="/estimates" component={Estimates} />
        <Route path="/rtp-leads" component={RtpLeads} />
        <Route path="/invoices" component={Invoices} />
        <Route path="/invoices/:invoiceId/folder" component={InvoiceFolder} />

        <Route path="/schedule" component={Schedule} />
        {!isPm && <Route path="/bookkeeping" component={Bookkeeping} />}
        {!isPm && <Route path="/workers" component={Workers} />}
        {!isPm && <Route path="/job-requests" component={JobRequests} />}
        <Route path="/reminders" component={Reminders} />
        {!isPm && <Route path="/pl-reports" component={PlReports} />}
        {!isPm && <Route path="/payroll" component={PayrollTab} />}
        {!isPm && <Route path="/timesheets" component={TimesheetsPage} />}
        {!isPm && <Route path="/tax-information" component={TaxInformation} />}
        <Route path="/create-quote" component={CreateQuote} />
        <Route path="/edit-quote/:id" component={EditQuote} />
        <Route path="/view-quote/:id" component={ViewQuote} />
        <Route path="/settings" component={Settings} />
        {!isPm && <Route path="/marketing" component={Marketing} />}
        {!isPm && <Route path="/audit-log" component={AuditLog} />}
        {/* Old foreman/PM landing pages — redirect to admin home so any
            bookmarks from before the PM-hub-equals-admin-portal change
            land on the right place. */}
        <Route path="/worker-portal/pm">{() => <RedirectTo to="/" />}</Route>
        <Route path="/worker-portal/pm/calendar">{() => <RedirectTo to="/schedule" />}</Route>
        <Route path="/worker-portal/pm/clients">{() => <RedirectTo to="/clients" />}</Route>
        <Route path="/worker-portal/pm/operations">{() => <RedirectTo to="/operations" />}</Route>
        {/* PMs/foremen can't access /workers anymore, so send their old
            bookmark back to the home dashboard instead of an unmounted route. */}
        <Route path="/worker-portal/pm/workers">{() => <RedirectTo to={isPm ? "/" : "/workers"} />}</Route>
        <Route path="/worker-portal/dashboard">{() => <RedirectTo to="/" />}</Route>
        {/* Safety net: an already-authenticated visit to /login (stale URL
            right after signing in, or an old bookmark) goes to the
            dashboard instead of the 404 page. */}
        <Route path="/login">{() => <RedirectTo to="/" />}</Route>
        <Route component={NotFound} />
      </Switch>
      </BillingGate>
    </Layout>
  );
}

function EmployeeRouter() {
  return (
    <Layout mode="employee">
      <Switch>
        {/* Each old dashboard tab is its own route now, so the sidebar can
            deep-link into a section and the browser back button works. */}
        <Route path="/worker-portal/jobs">{() => <WorkerDashboard section="jobs" />}</Route>
        <Route path="/worker-portal/time">{() => <WorkerDashboard section="time" />}</Route>
        <Route path="/worker-portal/calendar">{() => <WorkerDashboard section="calendar" />}</Route>
        <Route path="/worker-portal/active">{() => <WorkerDashboard section="active" />}</Route>
        <Route path="/worker-portal/profile">{() => <WorkerDashboard section="profile" />}</Route>
        {/* Worker job history + read-only (financially redacted) job folder. */}
        <Route path="/worker-portal/my-jobs" component={WorkerMyJobs} />
        <Route path="/worker-portal/my-jobs/:jobId" component={WorkerJobFolder} />
        <Route path="/worker-portal/open-jobs" component={WorkerOpenJobs} />
        <Route path="/worker-portal/open-jobs/:jobId" component={WorkerOpenJobDetail} />
        {/* Legacy tabbed-dashboard URL — send old bookmarks to the first section. */}
        <Route path="/worker-portal/dashboard">{() => <RedirectTo to="/worker-portal/jobs" />}</Route>
        {/* Worker notification inbox, opened from the header bell. */}
        <Route path="/worker-portal/tasks" component={WorkerImportantTasks} />
        <Route path="/worker-portal/leads/:leadId" component={WorkerLeadDetail} />
        {/* The PM hub tile grid is retired — its destinations live in the
            sidebar now, so the hub URL lands on the first PM section. */}
        <Route path="/worker-portal/pm">{() => <RedirectTo to="/worker-portal/pm/calendar" />}</Route>
        <Route path="/worker-portal/pm/calendar" component={WorkerPMCalendar} />
        <Route path="/worker-portal/pm/clients" component={WorkerPMClients} />
        <Route path="/worker-portal/pm/operations" component={WorkerPMOperations} />
        <Route path="/worker-portal/pm/workers" component={WorkerPMWorkers} />
        <Route>{() => {
          window.location.href = import.meta.env.BASE_URL.replace(/\/$/, "") + "/worker-portal/jobs";
          return null;
        }}</Route>
      </Switch>
    </Layout>
  );
}

function SplashScreen({ onFinish }: { onFinish: () => void }) {
  const [fadeOut, setFadeOut] = useState(false);

  useEffect(() => {
    const fadeTimer = setTimeout(() => setFadeOut(true), 2500);
    const finishTimer = setTimeout(onFinish, 3000);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(finishTimer);
    };
  }, [onFinish]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#f5f3f0]"
      style={{
        opacity: fadeOut ? 0 : 1,
        transition: "opacity 500ms ease-out",
      }}
    >
      <img
        src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
        alt="Company logo"
        className="w-40 h-40 object-contain"
      />
    </div>
  );
}

// "Start free trial" on the marketing page: open the new-company setup
// screen directly instead of the portal chooser.
function SignupRoute() {
  const { setPortalChoice, portalChoice } = useAuthContext();
  useEffect(() => {
    if (portalChoice !== "admin" && portalChoice !== "employee") setPortalChoice("setup");
  }, [portalChoice, setPortalChoice]);
  return <AuthGate />;
}

function AuthGate({ showLanding = false }: { showLanding?: boolean }) {
  const { isLoading, pinVerified, verifiedPortal, portalChoice } = useAuthContext();
  const [showSplash, setShowSplash] = useState(true);

  // Public marketing home page: first-time visitors (no portal chosen this
  // session) land on the product page immediately — no splash delay. The
  // "Log in" button on the landing page routes to /login, which renders
  // this same gate with showLanding=false and drops into the normal
  // portal-chooser flow.
  if (showLanding && !portalChoice && !isLoading) {
    return <Landing />;
  }

  if (showSplash || isLoading) {
    return <SplashScreen onFinish={() => setShowSplash(false)} />;
  }

  if (!portalChoice) {
    return <PortalChooser />;
  }

  if (portalChoice === "setup") {
    return <CreateCompany />;
  }

  if (portalChoice === "admin") {
    if (!pinVerified || verifiedPortal !== "admin") {
      return <PinLogin />;
    }
    return <AdminRouter isPm={false} />;
  }

  // Employee portal: there is no shared PIN anymore (Task #161). Workers
  // sign in directly with their email + personal PIN on the worker login
  // page. Once they have a workerToken, route them to the worker app.
  const hasWorkerToken = typeof window !== "undefined" && !!localStorage.getItem("workerToken");
  if (!hasWorkerToken) {
    return <WorkerPortal />;
  }
  // Foremen and project managers see the same portal as admins — same
  // layout, same navigation, same pages. Their worker token authorizes
  // against every admin API endpoint (see authMiddleware.ts). Plain
  // `member` workers stay on the unchanged employee router.
  const workerRole = typeof window !== "undefined" ? localStorage.getItem("workerRole") : null;
  if (workerRole === "foreman" || workerRole === "project_manager") {
    return <AdminRouter isPm={true} />;
  }
  return <EmployeeRouter />;
}

function PublicRouter() {
  return (
    <>
      <ScrollToTop />
      <Switch>
        <Route path="/portal/:token" component={Portal} />
        <Route path="/sign/:token" component={SignDocument} />
        <Route path="/plat-upload/:token" component={PlatUpload} />
        <Route path="/reset-password/:token" component={ResetPassword} />
        <Route path="/accept-invite/:token" component={AcceptInvite} />
        <Route path="/request-info/:token" component={RequestInfo} />
        {/* Compatibility when an older service worker serves the SPA for a preview URL. */}
        <Route path="/api/request-info/open/:token" component={RequestInfo} />
        <Route path="/intake/:companyId" component={Intake} />
        <Route path="/worker-portal" component={WorkerPortalLogin} />
        <Route path="/apply/:companyId" component={EmployeeApply} />
        <Route path="/apply" component={EmployeeApply} />
        <Route path="/login">{() => <AuthGate />}</Route>
        <Route path="/signup" component={SignupRoute} />
        <Route path="/">{() => <AuthGate showLanding />}</Route>
        <Route>{() => <AuthGate />}</Route>
      </Switch>
    </>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <TooltipProvider>
          <PullToRefresh>
            <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
              <AuthProvider>
                <PublicRouter />
              </AuthProvider>
            </WouterRouter>
          </PullToRefresh>
          <Toaster />
          <PWAInstallPrompt />
          <PwaUpdateBanner />
        </TooltipProvider>
      </LanguageProvider>
    </QueryClientProvider>
  );
}

export default App;
