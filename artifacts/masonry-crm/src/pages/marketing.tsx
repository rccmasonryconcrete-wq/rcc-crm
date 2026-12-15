import { useState, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useT } from "@/lib/i18n";
import {
  Megaphone,
  Sparkles,
  Mail,
  Share2,
  Check,
  X,
  RefreshCw,
  RotateCcw,
  ExternalLink,
  AlertTriangle,
  Loader2,
  FileText,
  Link2,
  Copy,
  Clock,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface MarketingItem {
  id: number;
  campaignId: number;
  kind: "email" | "social";
  platform: string | null;
  prospectCompany: string | null;
  prospectContact: string | null;
  prospectLocation: string | null;
  prospectEmail: string | null;
  prospectDescription: string | null;
  lowConfidence: boolean;
  angle: string | null;
  subject: string | null;
  content: string;
  hashtags: string[];
  status: string;
  errorMessage: string | null;
  errorCode: string | null;
  repliedAt: string | null;
}

interface AngleStat {
  angle: string;
  sent: number;
  replied: number;
}

interface Campaign {
  id: number;
  campaignNumber: number;
  runDate: string;
  source: string;
  driveStatus: string;
  driveLink: string | null;
  driveError: string | null;
  createdAt: string;
  items: MarketingItem[];
}

interface MetaPageCandidate {
  id: string;
  name: string;
  igLinked: boolean;
}

interface Connections {
  outlook: { configured: boolean; connected: boolean };
  meta: {
    configured: boolean;
    connected: boolean;
    accountLabel: string | null;
    pageName: string | null;
    instagramLinked: boolean;
    needsReconnect: boolean;
    tokenExpiresAt: string | null;
    pendingPages: MetaPageCandidate[];
  };
  linkedin: { configured: boolean; connected: boolean; accountLabel: string | null };
}

interface MarketingSettings {
  autoRunEnabled: boolean;
  autoRunTime: string;
  lastAutoRunDate: string | null;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    credentials: "include",
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  return data as T;
}

const STATUS_STYLES: Record<string, string> = {
  pending: "bg-amber-100 text-amber-800",
  sent: "bg-green-100 text-green-800",
  published: "bg-green-100 text-green-800",
  rejected: "bg-gray-200 text-gray-600",
  failed: "bg-red-100 text-red-700",
  manual: "bg-blue-100 text-blue-800",
};

function StatusBadge({ status }: { status: string }) {
  const t = useT();
  const labels: Record<string, string> = {
    pending: t("marketing.statusPending"),
    sent: t("marketing.statusSent"),
    published: t("marketing.statusPublished"),
    rejected: t("marketing.statusRejected"),
    failed: t("marketing.statusFailed"),
    manual: t("marketing.statusManual"),
  };
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLES[status] ?? "bg-gray-100 text-gray-700"}`}
      data-testid={`badge-status-${status}`}
    >
      {labels[status] ?? status}
    </span>
  );
}

function PlatformName({ platform }: { platform: string | null }) {
  const names: Record<string, string> = {
    instagram: "Instagram",
    facebook: "Facebook",
    linkedin: "LinkedIn",
  };
  return <>{platform ? (names[platform] ?? platform) : ""}</>;
}

export default function Marketing() {
  const t = useT();
  const { toast } = useToast();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [angleStats, setAngleStats] = useState<AngleStat[]>([]);
  const [connections, setConnections] = useState<Connections | null>(null);
  const [settings, setSettings] = useState<MarketingSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [itemBusy, setItemBusy] = useState<number | null>(null);
  const [archiveBusy, setArchiveBusy] = useState<number | null>(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [timeDraft, setTimeDraft] = useState("07:00");
  const [outlookDialogOpen, setOutlookDialogOpen] = useState(false);
  const [checkingOutlook, setCheckingOutlook] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [pagePickerOpen, setPagePickerOpen] = useState(false);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [pageSaving, setPageSaving] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // Notification deep link: /marketing?item=<id> scrolls to and highlights
  // that item's card once the campaigns have loaded.
  const [focusItemId, setFocusItemId] = useState<number | null>(() => {
    const raw = new URLSearchParams(window.location.search).get("item");
    const id = raw ? Number(raw) : NaN;
    return Number.isInteger(id) && id > 0 ? id : null;
  });

  const reload = useCallback(async () => {
    try {
      const [c, conn, s, stats] = await Promise.all([
        api<Campaign[]>("/marketing/campaigns"),
        api<Connections>("/marketing/connections"),
        api<MarketingSettings>("/marketing/settings"),
        api<AngleStat[]>("/marketing/stats"),
      ]);
      setCampaigns(c);
      setConnections(conn);
      setSettings(s);
      setAngleStats(stats);
      setTimeDraft(s.autoRunTime);
    } catch (err) {
      toast({
        title: t("marketing.loadFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [toast, t]);

  useEffect(() => {
    void reload();
    // Surface OAuth redirect results (?connected= / ?connect_error=).
    const params = new URLSearchParams(window.location.search);
    if (params.get("connected")) {
      toast({ title: t("marketing.connectSuccess") });
      window.history.replaceState({}, "", window.location.pathname);
    } else if (params.get("connect_pending") === "meta") {
      // Multi-Page account — the picker opens once connections load.
      setPagePickerOpen(true);
      window.history.replaceState({}, "", window.location.pathname);
    } else if (params.get("connect_error")) {
      const platform = params.get("connect_platform");
      const code = params.get("connect_error_code");
      if (platform === "meta") {
        setMetaError(code || "oauth_failed");
      } else {
        toast({
          title: t("marketing.connectFailed"),
          description: params.get("connect_error") ?? undefined,
          variant: "destructive",
        });
      }
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [reload, toast, t]);

  // Scroll the deep-linked item into view once it exists in the DOM, then
  // drop the query param so refreshes don't re-scroll. The highlight ring
  // stays until the user navigates away.
  useEffect(() => {
    if (loading || focusItemId == null) return;
    const el = document.querySelector(`[data-testid="item-${focusItemId}"]`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const params = new URLSearchParams(window.location.search);
      if (params.has("item")) {
        params.delete("item");
        const qs = params.toString();
        window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
      }
    } else {
      // Item not in the loaded campaigns (e.g. older than the 30-campaign
      // window) — clear the focus so nothing dangles.
      setFocusItemId(null);
    }
  }, [loading, focusItemId, campaigns]);

  // A pending Page selection survives reloads — reopen the picker.
  useEffect(() => {
    if (connections?.meta.pendingPages?.length) setPagePickerOpen(true);
  }, [connections]);

  const runCampaign = async () => {
    setRunning(true);
    try {
      await api("/marketing/run", { method: "POST", body: JSON.stringify({}) });
      toast({ title: t("marketing.runSuccess"), description: t("marketing.runSuccessDesc") });
      await reload();
    } catch (err) {
      toast({
        title: t("marketing.runFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setRunning(false);
    }
  };

  const itemAction = async (item: MarketingItem, action: "approve" | "reject" | "regenerate" | "retry") => {
    setItemBusy(item.id);
    try {
      const updated = await api<MarketingItem>(`/marketing/items/${item.id}/${action}`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setCampaigns((prev) =>
        prev.map((c) =>
          c.id === item.campaignId
            ? { ...c, items: c.items.map((i) => (i.id === updated.id ? updated : i)) }
            : c,
        ),
      );
      if (updated.status === "sent" || updated.status === "published") {
        toast({ title: updated.status === "sent" ? t("marketing.emailSent") : t("marketing.postPublished") });
      } else if (updated.status === "failed") {
        // Keep the raw provider text out of the toast — it stays in the
        // card's collapsible technical detail. Known codes get friendly copy.
        toast(
          updated.errorCode === "outlook_suspended"
            ? {
                title: t("marketing.errOutlookSuspendedTitle"),
                description: t("marketing.errOutlookSuspendedDesc"),
                variant: "destructive",
              }
            : {
                title: t("marketing.errSendFailedTitle"),
                description: t("marketing.errSendFailedToastDesc"),
                variant: "destructive",
              },
        );
      } else if (updated.status === "manual") {
        toast({ title: t("marketing.manualNeeded"), description: updated.errorMessage ?? undefined });
      }
    } catch (err) {
      toast({
        title: t("marketing.actionFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setItemBusy(null);
    }
  };

  const retryArchive = async (campaign: Campaign) => {
    setArchiveBusy(campaign.id);
    try {
      const updated = await api<Campaign>(`/marketing/campaigns/${campaign.id}/archive`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setCampaigns((prev) => prev.map((c) => (c.id === campaign.id ? { ...c, ...updated, items: c.items } : c)));
      toast({ title: t("marketing.archiveSaved") });
    } catch (err) {
      toast({
        title: t("marketing.archiveFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setArchiveBusy(null);
    }
  };

  const saveSettings = async (patch: Partial<MarketingSettings>) => {
    setSettingsSaving(true);
    try {
      const updated = await api<MarketingSettings>("/marketing/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      setSettings(updated);
      setTimeDraft(updated.autoRunTime);
      toast({ title: t("marketing.settingsSaved") });
    } catch (err) {
      toast({
        title: t("marketing.settingsFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSettingsSaving(false);
    }
  };

  const checkOutlookConnection = async () => {
    setCheckingOutlook(true);
    try {
      const conn = await api<Connections>("/marketing/connections");
      setConnections(conn);
      if (conn.outlook.connected) {
        setOutlookDialogOpen(false);
        toast({ title: t("marketing.outlookNowConnected") });
      } else {
        toast({ title: t("marketing.outlookStillNotConnected"), variant: "destructive" });
      }
    } catch (err) {
      toast({
        title: t("marketing.connectFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setCheckingOutlook(false);
    }
  };

  const connectPlatform = async (platform: "meta" | "linkedin") => {
    try {
      const redirectUri = `${window.location.origin}${BASE}/api/marketing/oauth/${platform}/callback`;
      // Relative path — the OAuth callback only redirects to same-origin
      // relative paths (open-redirect hardening).
      const returnTo = `${BASE}/marketing`;
      const { url } = await api<{ url: string }>(
        `/marketing/oauth/${platform}/start?redirectUri=${encodeURIComponent(redirectUri)}&returnTo=${encodeURIComponent(returnTo)}`,
      );
      window.location.href = url;
    } catch (err) {
      toast({
        title: t("marketing.connectFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    }
  };

  const disconnectMeta = async () => {
    setDisconnecting(true);
    try {
      await api("/marketing/connections/meta", { method: "DELETE" });
      setMetaError(null);
      setPagePickerOpen(false);
      toast({ title: t("marketing.disconnected") });
      await reload();
    } catch (err) {
      toast({
        title: t("marketing.disconnectFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setDisconnecting(false);
    }
  };

  const confirmPageSelection = async () => {
    if (!selectedPageId) return;
    setPageSaving(true);
    try {
      await api("/marketing/connections/meta/select-page", {
        method: "POST",
        body: JSON.stringify({ pageId: selectedPageId }),
      });
      setPagePickerOpen(false);
      setSelectedPageId(null);
      setMetaError(null);
      toast({ title: t("marketing.pickPageSaved") });
      await reload();
    } catch (err) {
      toast({
        title: t("marketing.connectFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setPageSaving(false);
    }
  };

  const metaErrorText = (code: string): string => {
    switch (code) {
      case "no_pages":
        return t("marketing.errNoPages");
      case "permissions_declined":
        return t("marketing.errPermissionsDeclined");
      case "page_not_found":
        return t("marketing.errPageNotFound");
      case "no_pending_selection":
        return t("marketing.errNoPending");
      default:
        return t("marketing.errOauthFailed");
    }
  };

  const copyContent = async (item: MarketingItem) => {
    const text = item.hashtags?.length
      ? `${item.content}\n\n${item.hashtags.map((h) => `#${h}`).join(" ")}`
      : item.content;
    await navigator.clipboard.writeText(text);
    toast({ title: t("marketing.copied") });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6 p-4 md:p-6" data-testid="page-marketing">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Megaphone className="h-7 w-7 text-primary" />
          <div>
            <h1 className="text-2xl font-bold">{t("marketing.title")}</h1>
            <p className="text-sm text-muted-foreground">{t("marketing.subtitle")}</p>
          </div>
        </div>
        <Button onClick={runCampaign} disabled={running} data-testid="button-run-campaign">
          {running ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}
          {running ? t("marketing.running") : t("marketing.runCampaign")}
        </Button>
      </div>

      {/* One banner instead of repeated red boxes when Microsoft has
          suspended the connected Outlook account. */}
      {campaigns.flatMap((c) => c.items).filter(
        (i) => i.status === "failed" && i.errorCode === "outlook_suspended",
      ).length >= 2 && (
        <div
          className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4"
          data-testid="banner-outlook-suspended"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
          <div>
            <p className="font-semibold text-red-800">{t("marketing.suspendedBannerTitle")}</p>
            <p className="mt-1 text-sm text-red-700">{t("marketing.suspendedBannerDesc")}</p>
          </div>
        </div>
      )}

      {/* Connections */}
      <div className="rounded-lg border bg-card p-4">
        <h2 className="mb-1 flex items-center gap-2 font-semibold">
          <Link2 className="h-4 w-4" /> {t("marketing.connections")}
        </h2>
        <p className="mb-3 text-xs text-muted-foreground">{t("marketing.connectionsAutosave")}</p>
        <div className="grid gap-3 md:grid-cols-3">
          <div className="rounded-md border p-3" data-testid="connection-outlook">
            <div className="flex items-center justify-between">
              <span className="font-medium">Outlook</span>
              {connections?.outlook.connected ? (
                <span className="text-xs font-medium text-green-700">{t("marketing.connected")}</span>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-red-600">{t("marketing.notConnected")}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setOutlookDialogOpen(true)}
                    data-testid="button-connect-outlook"
                  >
                    {t("marketing.connect")}
                  </Button>
                </div>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t("marketing.outlookDesc")}</p>
          </div>
          <div className="rounded-md border p-3" data-testid="connection-meta">
            <div className="flex items-center justify-between">
              <span className="font-medium">Facebook / Instagram</span>
              {connections?.meta.connected ? (
                connections.meta.needsReconnect ? (
                  <span className="text-xs font-medium text-amber-600">{t("marketing.reconnectNeeded")}</span>
                ) : (
                  <span className="text-xs font-medium text-green-700">{t("marketing.connected")}</span>
                )
              ) : connections?.meta.pendingPages?.length ? (
                <Button size="sm" variant="outline" onClick={() => setPagePickerOpen(true)} data-testid="button-pick-page">
                  {t("marketing.pickPageButton")}
                </Button>
              ) : connections?.meta.configured ? (
                <Button size="sm" variant="outline" onClick={() => connectPlatform("meta")} data-testid="button-connect-meta">
                  {t("marketing.connect")}
                </Button>
              ) : (
                <span className="text-xs font-medium text-amber-600">{t("marketing.notConfigured")}</span>
              )}
            </div>
            {connections?.meta.connected ? (
              <div className="mt-2 space-y-1.5">
                <p className="flex items-center gap-1.5 text-xs" data-testid="status-facebook-page">
                  <Check className="h-3 w-3 shrink-0 text-green-600" />
                  <span className="text-muted-foreground">{t("marketing.metaFacebookPage")}:</span>
                  <span className="truncate font-medium">{connections.meta.pageName || connections.meta.accountLabel}</span>
                </p>
                <p className="flex items-center gap-1.5 text-xs" data-testid="status-instagram">
                  {connections.meta.instagramLinked ? (
                    <>
                      <Check className="h-3 w-3 shrink-0 text-green-600" />
                      <span className="text-muted-foreground">Instagram:</span>
                      <span className="font-medium">{t("marketing.metaIgLinked")}</span>
                    </>
                  ) : (
                    <>
                      <X className="h-3 w-3 shrink-0 text-muted-foreground" />
                      <span className="text-muted-foreground">Instagram:</span>
                      <span className="font-medium">{t("marketing.metaIgNotLinked")}</span>
                    </>
                  )}
                </p>
                {!connections.meta.instagramLinked && (
                  <p className="text-xs text-muted-foreground">{t("marketing.metaIgHint")}</p>
                )}
                {connections.meta.needsReconnect && (
                  <p className="text-xs text-amber-700">{t("marketing.reconnectHint")}</p>
                )}
                <div className="flex gap-2 pt-1">
                  {connections.meta.needsReconnect && (
                    <Button size="sm" variant="outline" onClick={() => connectPlatform("meta")} data-testid="button-reconnect-meta">
                      {t("marketing.reconnect")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disconnecting}
                    onClick={() => void disconnectMeta()}
                    data-testid="button-disconnect-meta"
                  >
                    {disconnecting ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <X className="mr-1 h-3 w-3" />}
                    {t("marketing.disconnect")}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                {connections?.meta.pendingPages?.length
                  ? t("marketing.pickPagePendingHint")
                  : connections?.meta.configured
                    ? t("marketing.metaDesc")
                    : t("marketing.metaSetupHint")}
              </p>
            )}
            {metaError && (
              <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2" data-testid="meta-connect-error">
                <p className="flex items-start gap-1.5 text-xs text-red-700">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  {metaErrorText(metaError)}
                </p>
                <p className="mt-2 text-xs font-medium text-red-800">{t("marketing.setupChecklistTitle")}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-red-700">
                  <li>{t("marketing.setupStep1")}</li>
                  <li>{t("marketing.setupStep2")}</li>
                  <li>{t("marketing.setupStep3")}</li>
                  <li>{t("marketing.setupStep4")}</li>
                </ul>
                <Button
                  size="sm"
                  variant="ghost"
                  className="mt-1 h-6 px-2 text-xs"
                  onClick={() => setMetaError(null)}
                  data-testid="button-dismiss-meta-error"
                >
                  {t("marketing.errorDismiss")}
                </Button>
              </div>
            )}
          </div>
          <div className="rounded-md border p-3" data-testid="connection-linkedin">
            <div className="flex items-center justify-between">
              <span className="font-medium">LinkedIn</span>
              {connections?.linkedin.connected ? (
                <span className="text-xs font-medium text-green-700">{t("marketing.connected")}</span>
              ) : connections?.linkedin.configured ? (
                <Button size="sm" variant="outline" onClick={() => connectPlatform("linkedin")} data-testid="button-connect-linkedin">
                  {t("marketing.connect")}
                </Button>
              ) : (
                <span className="text-xs font-medium text-amber-600">{t("marketing.notConfigured")}</span>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {connections?.linkedin.connected
                ? connections.linkedin.accountLabel
                : connections?.linkedin.configured
                  ? t("marketing.linkedinDesc")
                  : t("marketing.linkedinSetupHint")}
            </p>
          </div>
        </div>
      </div>

      {/* Auto-run settings */}
      <div className="rounded-lg border bg-card p-4">
        <h2 className="mb-3 flex items-center gap-2 font-semibold">
          <Clock className="h-4 w-4" /> {t("marketing.autoRunTitle")}
        </h2>
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <Switch
              checked={settings?.autoRunEnabled ?? false}
              disabled={settingsSaving}
              onCheckedChange={(checked) => void saveSettings({ autoRunEnabled: checked })}
              data-testid="switch-auto-run"
            />
            <span className="text-sm">{t("marketing.autoRunEnable")}</span>
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="time"
              value={timeDraft}
              onChange={(e) => setTimeDraft(e.target.value)}
              className="w-32"
              data-testid="input-auto-run-time"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={settingsSaving || timeDraft === settings?.autoRunTime}
              onClick={() => void saveSettings({ autoRunTime: timeDraft })}
              data-testid="button-save-time"
            >
              {t("marketing.saveTime")}
            </Button>
            <span className="text-xs text-muted-foreground">{t("marketing.easternTime")}</span>
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">{t("marketing.autoRunNote")}</p>
      </div>

      {/* Per-angle cold email performance */}
      {angleStats.length > 0 && (
        <div className="rounded-lg border bg-card p-4" data-testid="section-angle-stats">
          <h2 className="mb-1 flex items-center gap-2 font-semibold">
            <Mail className="h-4 w-4" /> {t("marketing.statsTitle")}
          </h2>
          <p className="mb-3 text-xs text-muted-foreground">{t("marketing.statsSubtitle")}</p>
          <div className="space-y-1">
            {angleStats.map((s) => (
              <p key={s.angle} className="text-sm" data-testid={`stat-angle-${s.angle}`}>
                <span className="font-medium">{s.angle}</span>
                <span className="text-muted-foreground">
                  {" "}
                  — {s.sent} {t("marketing.statsSent")} / {s.replied} {t("marketing.statsReplied")}
                </span>
              </p>
            ))}
          </div>
        </div>
      )}

      {/* Campaigns */}
      {campaigns.length === 0 ? (
        <div className="rounded-lg border border-dashed p-12 text-center text-muted-foreground">
          <Sparkles className="mx-auto mb-3 h-8 w-8" />
          <p>{t("marketing.empty")}</p>
        </div>
      ) : (
        campaigns.map((campaign) => {
          const emails = campaign.items.filter((i) => i.kind === "email");
          const posts = campaign.items.filter((i) => i.kind === "social");
          return (
            <div key={campaign.id} className="rounded-lg border bg-card" data-testid={`campaign-${campaign.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                <div>
                  <h2 className="font-semibold">
                    {t("marketing.campaign")} {campaign.campaignNumber} — {campaign.runDate}
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    {campaign.source === "auto" ? t("marketing.sourceAuto") : t("marketing.sourceManual")}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {campaign.driveStatus === "saved" && campaign.driveLink ? (
                    <a
                      href={campaign.driveLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
                      data-testid={`link-drive-${campaign.id}`}
                    >
                      <FileText className="h-4 w-4" /> {t("marketing.driveSaved")}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : campaign.driveStatus === "failed" ? (
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 text-sm text-red-600">
                        <AlertTriangle className="h-4 w-4" /> {t("marketing.driveFailed")}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={archiveBusy === campaign.id}
                        onClick={() => void retryArchive(campaign)}
                        data-testid={`button-retry-archive-${campaign.id}`}
                      >
                        {archiveBusy === campaign.id ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <RotateCcw className="mr-1 h-3 w-3" />
                        )}
                        {t("marketing.retry")}
                      </Button>
                    </div>
                  ) : (
                    <span className="text-sm text-muted-foreground">{t("marketing.drivePending")}</span>
                  )}
                </div>
              </div>

              <div className="space-y-4 p-4">
                {emails.length > 0 && (
                  <div>
                    <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-muted-foreground">
                      <Mail className="h-4 w-4" /> {t("marketing.coldEmails")}
                    </h3>
                    <div className="grid gap-3 lg:grid-cols-3">
                      {emails.map((item) => (
                        <ItemCard
                          key={item.id}
                          item={item}
                          busy={itemBusy === item.id}
                          focused={focusItemId === item.id}
                          onAction={itemAction}
                          onCopy={copyContent}
                        />
                      ))}
                    </div>
                  </div>
                )}
                {posts.length > 0 && (
                  <div>
                    <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-muted-foreground">
                      <Share2 className="h-4 w-4" /> {t("marketing.socialPosts")}
                    </h3>
                    <div className="grid gap-3 lg:grid-cols-3">
                      {posts.map((item) => (
                        <ItemCard
                          key={item.id}
                          item={item}
                          busy={itemBusy === item.id}
                          focused={focusItemId === item.id}
                          onAction={itemAction}
                          onCopy={copyContent}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })
      )}

      <Dialog open={outlookDialogOpen} onOpenChange={setOutlookDialogOpen}>
        <DialogContent data-testid="dialog-connect-outlook">
          <DialogHeader>
            <DialogTitle>{t("marketing.outlookDialogTitle")}</DialogTitle>
            <DialogDescription>{t("marketing.outlookDialogIntro")}</DialogDescription>
          </DialogHeader>
          <ol className="list-decimal space-y-2 pl-5 text-sm">
            <li>{t("marketing.outlookStep1")}</li>
            <li>{t("marketing.outlookStep2")}</li>
            <li>{t("marketing.outlookStep3")}</li>
          </ol>
          <p className="text-xs text-muted-foreground">{t("marketing.outlookAutosaveNote")}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOutlookDialogOpen(false)} data-testid="button-outlook-close">
              {t("marketing.outlookClose")}
            </Button>
            <Button onClick={() => void checkOutlookConnection()} disabled={checkingOutlook} data-testid="button-outlook-check">
              {checkingOutlook ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
              {t("marketing.outlookCheck")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pagePickerOpen} onOpenChange={setPagePickerOpen}>
        <DialogContent data-testid="dialog-pick-page">
          <DialogHeader>
            <DialogTitle>{t("marketing.pickPageTitle")}</DialogTitle>
            <DialogDescription>{t("marketing.pickPageDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {(connections?.meta.pendingPages ?? []).map((page) => (
              <button
                key={page.id}
                type="button"
                onClick={() => setSelectedPageId(page.id)}
                className={`flex w-full items-center justify-between rounded-md border p-3 text-left text-sm transition-colors ${
                  selectedPageId === page.id ? "border-primary bg-primary/5" : "hover:bg-muted/50"
                }`}
                data-testid={`option-page-${page.id}`}
              >
                <span className="font-medium">{page.name}</span>
                <span className={`text-xs ${page.igLinked ? "text-green-700" : "text-muted-foreground"}`}>
                  {page.igLinked ? t("marketing.pickPageIgBadge") : t("marketing.pickPageNoIgBadge")}
                </span>
              </button>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPagePickerOpen(false)} data-testid="button-pick-page-cancel">
              {t("marketing.pickPageCancel")}
            </Button>
            <Button
              disabled={!selectedPageId || pageSaving}
              onClick={() => void confirmPageSelection()}
              data-testid="button-pick-page-confirm"
            >
              {pageSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />}
              {t("marketing.pickPageConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ItemCard({
  item,
  busy,
  focused,
  onAction,
  onCopy,
}: {
  item: MarketingItem;
  busy: boolean;
  focused?: boolean;
  onAction: (item: MarketingItem, action: "approve" | "reject" | "regenerate" | "retry") => Promise<void>;
  onCopy: (item: MarketingItem) => Promise<void>;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const preview = item.content.length > 260 && !expanded ? `${item.content.slice(0, 260)}…` : item.content;

  return (
    <div
      className={`flex flex-col rounded-md border p-3 ${
        focused ? "ring-2 ring-emerald-500 ring-offset-2" : ""
      }`}
      data-testid={`item-${item.id}`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          {item.kind === "email" ? (
            <>
              <p className="truncate font-medium">{item.prospectCompany}</p>
              <p className="truncate text-xs text-muted-foreground">
                {[item.prospectContact, item.prospectLocation].filter(Boolean).join(" · ")}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {item.prospectEmail || t("marketing.noEmail")}
              </p>
            </>
          ) : (
            <p className="font-medium">
              <PlatformName platform={item.platform} />
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <StatusBadge status={item.status} />
          {item.repliedAt && (
            <span
              className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800"
              data-testid={`badge-replied-${item.id}`}
            >
              {t("marketing.replied")}
            </span>
          )}
        </div>
      </div>

      {item.lowConfidence && item.kind === "email" && (
        <p className="mb-2 flex items-center gap-1 text-xs text-amber-600">
          <AlertTriangle className="h-3 w-3" /> {t("marketing.lowConfidence")}
        </p>
      )}

      {item.subject && (
        <p className="mb-1 text-sm font-medium" data-testid={`text-subject-${item.id}`}>
          {item.subject}
        </p>
      )}
      <p
        className="mb-2 flex-1 cursor-pointer whitespace-pre-wrap text-sm text-muted-foreground"
        onClick={() => setExpanded((v) => !v)}
        data-testid={`text-content-${item.id}`}
      >
        {preview}
      </p>
      {item.hashtags?.length > 0 && (
        <p className="mb-2 text-xs text-primary">{item.hashtags.map((h) => `#${h}`).join(" ")}</p>
      )}
      {item.errorMessage && (
        <div className="mb-2 rounded bg-red-50 p-2 text-xs text-red-700" data-testid={`text-error-${item.id}`}>
          {item.errorCode === "outlook_suspended" ? (
            <>
              <p className="font-medium" data-testid={`text-error-title-${item.id}`}>
                {t("marketing.errOutlookSuspendedTitle")}
              </p>
              <p className="mt-1">{t("marketing.errOutlookSuspendedDesc")}</p>
            </>
          ) : (
            <p className="font-medium" data-testid={`text-error-title-${item.id}`}>
              {t("marketing.errSendFailedTitle")}
            </p>
          )}
          <details className="mt-1">
            <summary className="cursor-pointer text-red-500">{t("marketing.errShowDetail")}</summary>
            <p className="mt-1 whitespace-pre-wrap text-red-500" data-testid={`text-error-detail-${item.id}`}>
              {item.errorMessage}
            </p>
          </details>
        </div>
      )}

      <div className="mt-auto flex flex-wrap gap-2">
        {item.status === "pending" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => void onAction(item, "approve")} data-testid={`button-approve-${item.id}`}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="mr-1 h-3 w-3" />}
              {item.kind === "email" ? t("marketing.approveSend") : t("marketing.approvePublish")}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void onAction(item, "reject")} data-testid={`button-reject-${item.id}`}>
              <X className="mr-1 h-3 w-3" /> {t("marketing.reject")}
            </Button>
          </>
        )}
        {(item.status === "pending" || item.status === "rejected") && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onAction(item, "regenerate")} data-testid={`button-regenerate-${item.id}`}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-3 w-3" />}
            {t("marketing.regenerate")}
          </Button>
        )}
        {(item.status === "failed" || item.status === "manual") && (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void onAction(item, "retry")} data-testid={`button-retry-${item.id}`}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="mr-1 h-3 w-3" />}
              {t("marketing.retry")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onAction(item, "reject")} data-testid={`button-dismiss-${item.id}`}>
              <X className="mr-1 h-3 w-3" /> {t("marketing.dismiss")}
            </Button>
          </>
        )}
        {item.kind === "social" && (
          <Button size="sm" variant="ghost" onClick={() => void onCopy(item)} data-testid={`button-copy-${item.id}`}>
            <Copy className="mr-1 h-3 w-3" /> {t("marketing.copy")}
          </Button>
        )}
      </div>
    </div>
  );
}
