import { Link, useLocation } from "wouter";
import { 
  LayoutDashboard, 
  HardHat, 
  FileText, 
  Receipt, 
  Menu,
  BookOpen,
  UserCog,
  ChevronDown,
  ChevronRight,
  BarChart3,
  Landmark,
  DollarSign,
  Receipt as ReceiptIcon,
  LogOut,
  Briefcase,
  Moon,
  Sun,
  // Languages icon is consumed by <LanguageToggleSidebar/> imported below.
  Settings,
  History,
  Megaphone,
  Hammer,
  ClipboardCheck,
  Clock3,
  CalendarDays,
  Users,
  ClipboardList,
  SearchCheck,
  MessagesSquare,
  ListChecks,
  Folder, CreditCard } from "lucide-react";
import { useState, useEffect, useCallback, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet";
import { useAuthContext } from "@/components/auth-provider";
import { LanguageToggleSidebar, useT } from "@/lib/i18n";
import { NotificationBell } from "@/components/notification-bell";
import { WorkerNotificationBell } from "@/components/worker-notification-bell";
import { apiGet } from "@/lib/api";
import { companyLogoUrl } from "@/lib/brand-logo";
import { useListRtpLeads, useListInvoices, useListJobs } from "@workspace/api-client-react";
import { isJobInProgress, todayLocalDate } from "@/lib/jobStatus";

type NavItem = {
  name: string;
  nameKey?: string;
  href: string;
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  // When set, this item renders a live count badge (urgency signal). The
  // count is computed in Layout and threaded down by badge key.
  badge?: "pmQuestions" | "rtp" | "scheduled" | "inProgress" | "invoices";
  // Other routes that should highlight this item (e.g. every job stage
  // highlights "Jobs").
  matches?: string[];
};

// The five job stages live on separate screens; together they are the
// "Jobs" board. Order = the order work moves through.
export const JOB_STAGES: { href: string; nameKey: string; descKey: string; badge?: NonNullable<NavItem["badge"]> }[] = [
  { href: "/estimates", nameKey: "stage.new", descKey: "stage.new.desc" },
  { href: "/rtp-leads", nameKey: "stage.ready", descKey: "stage.ready.desc", badge: "rtp" },
  { href: "/jobs", nameKey: "stage.scheduled", descKey: "stage.scheduled.desc", badge: "scheduled" },
  { href: "/in-progress", nameKey: "stage.inProgress", descKey: "stage.inProgress.desc", badge: "inProgress" },
  { href: "/invoices", nameKey: "stage.invoiced", descKey: "stage.invoiced.desc", badge: "invoices" },
];

// Exact stage screens only — sub-pages such as /jobs/:id/folder are not
// part of the board.
export function currentJobStage(location: string) {
  const path = location.split("?")[0].replace(/\/$/, "") || "/";
  return JOB_STAGES.find((st) => st.href === path);
}

function isItemActive(item: NavItem, location: string): boolean {
  const hit = (href: string) => location === href || (href !== "/" && location.startsWith(href + "/")) || (href !== "/" && location.startsWith(href + "?"));
  if (hit(item.href)) return true;
  return (item.matches ?? []).some(hit);
}

type BadgeCounts = Partial<Record<NonNullable<NavItem["badge"]>, number>>;

type NavGroup = {
  group: string;
  groupKey?: string;
  icon: React.ComponentType<{ className?: string }>;
  children: NavItem[];
};

type NavEntry = NavItem | NavGroup;

function isGroup(entry: NavEntry): entry is NavGroup {
  return "group" in entry;
}

const JOB_STAGE_ROUTES = JOB_STAGES.map((st) => st.href);

const adminNavigation: NavEntry[] = [
  { name: "Today", nameKey: "nav.today", href: "/", icon: LayoutDashboard },
  { name: "Jobs", nameKey: "nav.jobs", href: "/estimates", icon: Briefcase, badge: "rtp", matches: JOB_STAGE_ROUTES },
  { name: "Project manager", nameKey: "nav.projectManager", href: "/project-manager", icon: MessagesSquare, badge: "pmQuestions" },
  { name: "Customers", nameKey: "nav.customers", href: "/clients", icon: Users },
  { name: "Calendar", nameKey: "nav.calendar", href: "/schedule", icon: CalendarDays },
  {
    group: "Money",
    groupKey: "nav.money",
    icon: Landmark,
    children: [
      { name: "Invoices", nameKey: "nav.invoices", href: "/invoices", icon: Receipt },
      { name: "Bookkeeping", nameKey: "nav.bookkeeping", href: "/bookkeeping", icon: BookOpen },
      { name: "P&L Reports", nameKey: "nav.plReports", href: "/pl-reports", icon: BarChart3 },
      { name: "Payroll", nameKey: "nav.payroll", href: "/payroll", icon: DollarSign },
      { name: "Timesheets", nameKey: "nav.timesheets", href: "/timesheets", icon: Clock3 },
      { name: "Tax Information", nameKey: "nav.taxInfo", href: "/tax-information", icon: ReceiptIcon },
    ],
  },
  {
    group: "Team",
    groupKey: "nav.team",
    icon: UserCog,
    children: [
      { name: "Workers", nameKey: "nav.workers", href: "/workers", icon: UserCog },
      { name: "Job Requests", nameKey: "nav.jobRequests", href: "/job-requests", icon: SearchCheck },
    ],
  },
  {
    group: "More",
    groupKey: "nav.more",
    icon: Folder,
    children: [
      { name: "Marketing", nameKey: "nav.marketing", href: "/marketing", icon: Megaphone },
      { name: "Materials", nameKey: "nav.materials", href: "/materials", icon: Hammer },
      { name: "Reminders", nameKey: "nav.reminders", href: "/reminders", icon: ClipboardList },
      { name: "Audit Log", nameKey: "nav.auditLog", href: "/audit-log", icon: History },
      { name: "Billing", nameKey: "nav.billing", href: "/billing", icon: CreditCard },
    ],
  },
  { name: "Get set up", nameKey: "nav.setup", href: "/setup", icon: ListChecks },
  { name: "Settings", nameKey: "nav.settings", href: "/settings", icon: Settings },
];

const workerNavigation: NavEntry[] = [
  { name: "Jobs", nameKey: "wd.tabs.jobs", href: "/worker-portal/jobs", icon: Folder },
  { name: "My Jobs", nameKey: "wd.tabs.myJobs", href: "/worker-portal/my-jobs", icon: Briefcase },
  { name: "Open Jobs", nameKey: "wd.tabs.openJobs", href: "/worker-portal/open-jobs", icon: SearchCheck },
  { name: "Time", nameKey: "wd.tabs.time", href: "/worker-portal/time", icon: Clock3 },
  { name: "Calendar", nameKey: "wd.tabs.calendar", href: "/worker-portal/calendar", icon: CalendarDays },
  { name: "Active Jobs", nameKey: "wd.tabs.active", href: "/worker-portal/active", icon: Hammer },
  { name: "Profile", nameKey: "wd.tabs.profile", href: "/worker-portal/profile", icon: UserCog },
];
const foremanNavigation: NavEntry[] = [
  { name: "Today", nameKey: "nav.today", href: "/", icon: LayoutDashboard },
  { name: "Jobs", nameKey: "nav.jobs", href: "/estimates", icon: Briefcase, badge: "rtp", matches: JOB_STAGE_ROUTES },
  { name: "Project manager", nameKey: "nav.projectManager", href: "/project-manager", icon: MessagesSquare, badge: "pmQuestions" },
  { name: "Customers", nameKey: "nav.customers", href: "/clients", icon: Users },
  { name: "Calendar", nameKey: "nav.calendar", href: "/schedule", icon: CalendarDays },
  { name: "Settings", nameKey: "nav.settings", href: "/settings", icon: Settings },
];

function NavLink({ item, location, badgeCounts = {} }: { item: NavItem; location: string; indent?: boolean; badgeCounts?: BadgeCounts }) {
  const t = useT();
  const isActive = isItemActive(item, location);
  const badgeCount = item.badge ? badgeCounts[item.badge] ?? 0 : 0;
  const showBadge = badgeCount > 0;
  return (
    <Link href={item.href} className="block">
      <div
        className={`group flex items-center px-3 py-2.5 text-sm font-medium rounded-xl transition-all duration-200 ${
          isActive
            ? "bg-sidebar-primary text-sidebar-primary-foreground shadow-md shadow-primary/20"
            : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        }`}
      >
        <item.icon
          className={`mr-3 h-4 w-4 shrink-0 transition-colors ${
            isActive ? "text-sidebar-primary-foreground" : "text-sidebar-foreground/50 group-hover:text-sidebar-accent-foreground"
          }`}
          aria-hidden={true}
        />
        <span className="flex-1">{item.nameKey ? t(item.nameKey) : item.name}</span>
        {showBadge && (
          <span
            className="ml-2 inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-amber-500 text-white text-[11px] font-bold"
            data-testid={`badge-${item.badge}-count`}
          >
            {badgeCount}
          </span>
        )}
      </div>
    </Link>
  );
}

function NavGroupSection({ entry, location, badgeCounts = {} }: { entry: NavGroup; location: string; badgeCounts?: BadgeCounts }) {
  const t = useT();
  const anyChildActive = entry.children.some(c => isItemActive(c, location));
  const [open, setOpen] = useState(anyChildActive);

  useEffect(() => {
    if (anyChildActive) setOpen(true);
  }, [anyChildActive]);

  return (
    <div>
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full group flex items-center px-3 py-2.5 text-sm font-medium rounded-xl transition-all duration-200 text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      >
        <entry.icon className="mr-3 h-4 w-4 shrink-0 text-sidebar-foreground/50 group-hover:text-sidebar-accent-foreground" />
        <span className="flex-1 text-left">{entry.groupKey ? t(entry.groupKey) : entry.group}</span>
        {open
          ? <ChevronDown className="h-3.5 w-3.5 text-sidebar-foreground/40" />
          : <ChevronRight className="h-3.5 w-3.5 text-sidebar-foreground/40" />}
      </button>
      {open && (
        <div className="mt-0.5 ml-3 pl-3 border-l border-sidebar-border/40 space-y-0.5">
          {entry.children.map(child => (
            <NavLink key={child.name} item={child} location={location} badgeCounts={badgeCounts} indent />
          ))}
        </div>
      )}
    </div>
  );
}

export function Layout({ children, mode }: { children: React.ReactNode; mode: "admin" | "employee" | "foreman" }) {
  const [location, navigate] = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { logout, setPortalChoice, companyName, companyId } = useAuthContext();
  const queryClient = useQueryClient();
  const [isDark, setIsDark] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("rcc-theme") === "dark";
    }
    return false;
  });

  const toggleDark = useCallback(() => {
    setIsDark(prev => {
      const next = !prev;
      document.documentElement.classList.toggle("dark", next);
      localStorage.setItem("rcc-theme", next ? "dark" : "light");
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark);
  }, []);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location]);

  const t = useT();
  const { verifiedPortal } = useAuthContext();
  // RTP pipeline count for the nav badge (urgency signal). Only fetched for
  // admin/foreman portals — the employee portal has no access to this endpoint.
  const { data: rtpLeads } = useListRtpLeads({
    query: { enabled: mode !== "employee", staleTime: 30_000 },
  });
  const rtpCount = rtpLeads?.length ?? 0;
  // Open-invoice count for the Invoices nav badge. Reuses the same query
  // hook as the Invoices page so the cache is shared and the badge refreshes
  // when invoice statuses change. Counts the statuses still needing
  // attention — draft, sent, and partially paid. Paid and voided invoices
  // are settled and excluded (statuses listed explicitly so a future status
  // can't silently inflate the badge).
  const { data: invoices } = useListInvoices(undefined, {
    query: { enabled: mode !== "employee", staleTime: 30_000 },
  });
  const OPEN_INVOICE_STATUSES = ["draft", "sent", "partial"];
  const pendingInvoiceCount =
    invoices?.filter((inv) => OPEN_INVOICE_STATUSES.includes(inv.status ?? "")).length ?? 0;
  // Scheduled / In Progress counts for their nav badges. Reuses the same
  // useListJobs hook as the Jobs pages (shared cache) and the same
  // date-driven partition (isJobInProgress) those pages use, so each badge
  // always matches the number of jobs shown on its page.
  const { data: navJobs } = useListJobs(undefined, {
    query: { enabled: mode !== "employee", staleTime: 30_000 },
  });
  const navToday = todayLocalDate();
  const inProgressCount = navJobs?.filter((job) => isJobInProgress(job, navToday)).length ?? 0;
  const scheduledCount = (navJobs?.length ?? 0) - inProgressCount;
  const { data: pmCount } = useQuery({
    queryKey: ["project-manager-count"],
    queryFn: () => apiGet<{ open: number }>("/project-manager/count"),
    enabled: mode !== "employee",
    staleTime: 30_000,
    refetchInterval: 120_000,
    retry: false,
  });
  const badgeCounts: BadgeCounts = {
    pmQuestions: pmCount?.open ?? 0,
    rtp: rtpCount,
    scheduled: scheduledCount,
    inProgress: inProgressCount,
    invoices: pendingInvoiceCount,
  };
  // Worker-portal identity for the employee sidebar: role decides whether we
  // show the regular worker sections or the PM/foreman destinations, and
  // classification gates the W2-only Time entry. Shares the ["worker-me"]
  // query key with the worker pages so the cache is reused and role gating
  // stays consistent with what the pages themselves verify.
  const workerToken = typeof window !== "undefined" ? localStorage.getItem("workerToken") : null;
  const { data: workerMe } = useQuery<{ role?: string; classification?: string }>({
    queryKey: ["worker-me"],
    queryFn: async () => {
      const res = await fetch(`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/worker-portal/me`, {
        headers: { Authorization: `Bearer ${localStorage.getItem("workerToken") ?? ""}` },
      });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return res.json() as Promise<{ role?: string; classification?: string }>;
    },
    enabled: mode === "employee" && !!workerToken,
  });
  // Fall back to the login-time cached role so the sidebar doesn't flash the
  // wrong section list while /me is in flight.
  const storedWorkerRole = typeof window !== "undefined" ? localStorage.getItem("workerRole") : null;
  const workerRole = workerMe?.role ?? storedWorkerRole ?? undefined;
  const isWorkerPm = workerRole === "foreman" || workerRole === "project_manager";
  const employeeNavigation = isWorkerPm
    ? workerPmNavigation
    : workerNavigation.filter(
        (e) => isGroup(e) || e.href !== "/worker-portal/time" || workerMe?.classification === "w2",
      );
  // Foremen / PMs share the admin Layout (mode="admin") via AdminRouter.
  // The audit-log entry stays admin-only — only sessions whose admin PIN
  // has been verified (`verifiedPortal === "admin"`) see it. Worker
  // tokens never set verifiedPortal=admin, so this naturally hides the
  // entry from foremen and PMs without depending on stale localStorage.
  const isAdminVerified = verifiedPortal === "admin";
  const baseNavigation =
    mode === "admin" ? adminNavigation : mode === "foreman" ? foremanNavigation : employeeNavigation;
  const navigation = mode === "admin" && !isAdminVerified
    ? baseNavigation.filter((e) => isGroup(e) || e.href !== "/audit-log")
    : baseNavigation;
  const roleLabel = mode === "admin" ? t("layout.role.admin") : t("layout.role.employee");
  // In the worker portal the account card shows the signed-in worker's name
  // (their old top-bar identity) instead of the generic role label.
  const workerName = mode === "employee" && typeof window !== "undefined" ? localStorage.getItem("workerName") : null;
  const accountLabel = workerName || roleLabel;

  // Worker sessions are bearer-token based (no server session cookie), so the
  // sidebar logout must clear the token + cached identity and land back on the
  // worker login page — mirroring what the old top-bar logout buttons did.
  const handleLogout = useCallback(() => {
    if (mode === "employee") {
      localStorage.removeItem("workerToken");
      localStorage.removeItem("workerName");
      localStorage.removeItem("workerId");
      localStorage.removeItem("workerRole");
      queryClient.clear();
      navigate("/worker-portal");
      return;
    }
    logout();
  }, [mode, logout, queryClient, navigate]);

  const SidebarContent = () => (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground relative overflow-hidden">
      <div 
        className="absolute inset-0 opacity-20 pointer-events-none mix-blend-overlay"
        style={{ 
          backgroundImage: `url('${import.meta.env.BASE_URL}images/sidebar-bg.png')`,
          backgroundSize: "cover",
          backgroundPosition: "center"
        }}
      />
      
      <div className="flex h-16 shrink-0 items-center px-6 border-b border-sidebar-border relative z-10">
        <img
          src={companyLogoUrl(companyId)}
          alt={companyName || "Company logo"}
          className="h-10 w-auto object-contain"
        />
      </div>

      {mode === "employee" && (
        <div className="mx-4 mt-4 bg-sidebar-accent/30 border border-sidebar-border/30 rounded-xl p-3 relative z-10">
          <p className="text-xs font-medium text-sidebar-foreground/60 uppercase tracking-wide mb-1">{t("layout.employeePortal")}</p>
          <p className="text-xs text-sidebar-foreground/50">{t("layout.workerAccessMode")}</p>
        </div>
      )}
      
      <nav className="flex-1 space-y-0.5 px-4 py-6 overflow-y-auto relative z-10">
        {navigation.map((entry) => {
          if (isGroup(entry)) {
            return <NavGroupSection key={entry.group} entry={entry} location={location} badgeCounts={badgeCounts} />;
          }
          return <NavLink key={entry.name} item={entry} location={location} badgeCounts={badgeCounts} />;
        })}
      </nav>
      
      <div className="p-4 border-t border-sidebar-border relative z-10 space-y-2">
        <button
          onClick={toggleDark}
          className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium text-sidebar-foreground/50 hover:text-white hover:bg-sidebar-accent/50 border border-sidebar-border/30 transition-colors"
        >
          <span className="flex items-center gap-2">
            {isDark ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
            {isDark ? t("layout.darkMode") : t("layout.lightMode")}
          </span>
          <div className={`relative w-9 h-5 rounded-full transition-colors ${isDark ? "bg-primary" : "bg-sidebar-foreground/20"}`}>
            <div className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${isDark ? "translate-x-4" : "translate-x-0.5"}`} />
          </div>
        </button>
        {/* Language toggle sits directly under the theme toggle so the
            two appearance/locale controls live together. */}
        <LanguageToggleSidebar />
        <button
          onClick={() => setPortalChoice(null)}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-sidebar-foreground/50 hover:text-white hover:bg-sidebar-accent/50 border border-sidebar-border/30 transition-colors"
        >
          {t("layout.switchPortal")}
        </button>
        <div className="flex items-center gap-3 px-3 py-2 rounded-xl bg-sidebar-accent/50 border border-sidebar-border/50">
          <div className="h-8 w-8 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold text-sm">
            {accountLabel[0]}
          </div>
          <div className="flex flex-col flex-1 min-w-0">
            <span className="text-sm font-medium text-white leading-none mb-1 truncate">
              {accountLabel}
            </span>
            <span className="text-xs text-sidebar-foreground/60 leading-none">{companyName || "RCC CRM"}</span>
          </div>
          <button
            onClick={handleLogout}
            title={t("layout.logOut")}
            className="shrink-0 p-1.5 rounded-lg text-sidebar-foreground/50 hover:text-white hover:bg-sidebar-accent transition-colors"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen bg-background text-foreground overflow-hidden font-sans">
      <div className="hidden lg:flex lg:w-72 lg:flex-col lg:fixed lg:inset-y-0 z-20 shadow-2xl shadow-black/10">
        <SidebarContent />
      </div>

      <div className="flex flex-1 flex-col lg:pl-72 w-full">
        <div className="sticky top-0 z-10 flex h-16 flex-shrink-0 items-center gap-x-4 border-b border-border/40 bg-background/80 backdrop-blur-xl px-4 shadow-sm">
          <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="-m-2.5 p-2.5 text-muted-foreground hover:text-foreground lg:hidden"
              >
                <span className="sr-only">{t("layout.openSidebar")}</span>
                <Menu className="h-6 w-6" aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="p-0 w-72 border-r-0">
              <SheetTitle className="sr-only">Navigation Menu</SheetTitle>
              <SidebarContent />
            </SheetContent>
          </Sheet>
          <div className="flex flex-1 gap-x-4 self-stretch lg:gap-x-6">
            <div className="flex flex-1 items-center lg:hidden">
              <img
                src={companyLogoUrl(companyId)}
                alt={companyName || "Company logo"}
                className="h-8 w-auto object-contain"
              />
            </div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {mode === "admin" && <NotificationBell />}
            {/* Worker-facing bell: badge with unread count, navigates to the
                Important Tasks inbox. Lives in the Layout header so it's in
                the top-right of every worker view. */}
            {mode === "employee" && <WorkerNotificationBell />}
          </div>
        </div>

        <main className="flex-1 overflow-y-auto w-full">
          <div className="h-full w-full py-6 sm:py-8 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto">
            {mode !== "employee" && <JobStageTabs location={location} badgeCounts={badgeCounts} />}
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

// Tabs that tie the five job-stage screens together into one "Jobs" board,
// so the flow New → Ready → Scheduled → In Progress → Invoiced is visible.
function JobStageTabs({ location, badgeCounts }: { location: string; badgeCounts: BadgeCounts }) {
  const t = useT();
  const current = currentJobStage(location);
  const activeRef = useRef<HTMLAnchorElement | null>(null);
  // On narrow screens the tabs scroll sideways; keep the current stage visible.
  useEffect(() => {
    const id = window.setTimeout(() => {
      activeRef.current?.scrollIntoView?.({ inline: "end", block: "nearest" });
    }, 150);
    return () => window.clearTimeout(id);
  }, [current?.href]);
  if (!current) return null;
  return (
    <div className="mb-6" data-testid="job-stage-tabs">
      <nav aria-label={t("nav.jobs")} className="flex gap-1 overflow-x-auto rounded-xl border bg-muted/40 p-1">
        {JOB_STAGES.map((st, i) => {
          const active = st.href === current.href;
          const count = st.badge ? badgeCounts[st.badge] ?? 0 : 0;
          return (
            <Link key={st.href} href={st.href} className="shrink-0" aria-current={active ? "page" : undefined} ref={active ? activeRef : undefined}>
              <div
                data-testid={`stage-tab-${st.nameKey.split(".")[1]}`}
                className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors ${
                  active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold ${active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{i + 1}</span>
                {t(st.nameKey)}
                {count > 0 && (
                  <span data-testid={`stage-badge-${st.badge}-count`} className="inline-flex min-w-[1.25rem] h-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-[11px] font-bold text-white">{count}</span>
                )}
              </div>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

export function PageHeader({ title, description, children }: { title: string, description?: string, children?: React.ReactNode }) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between mb-6 sm:mb-8 gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl sm:text-4xl font-display font-bold text-foreground tracking-tight">{title}</h1>
        {description && <p className="mt-2 text-sm sm:text-base text-muted-foreground">{description}</p>}
      </div>
      {children && (
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          {children}
        </div>
      )}
    </div>
  );
}

const workerPmNavigation: NavEntry[] = [
  { name: "Calendar", nameKey: "pm.tile.calendar.title", href: "/worker-portal/pm/calendar", icon: CalendarDays },
  { name: "Clients", nameKey: "pm.tile.clients.title", href: "/worker-portal/pm/clients", icon: Users },
  { name: "Operations", nameKey: "pm.tile.operations.title", href: "/worker-portal/pm/operations", icon: ClipboardList },
  { name: "Workers", nameKey: "pm.tile.workers.title", href: "/worker-portal/pm/workers", icon: HardHat },
  { name: "My Jobs", nameKey: "pm.tile.myjobs.title", href: "/worker-portal/jobs", icon: Briefcase },
];
