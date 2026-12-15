import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import {
  exportAuditLogPdf,
  getExportAuditLogCsvUrl,
  useListAuditLog,
  useListAuditLogActors,
  useUndoAuditLogEntry,
  useListAuditLogEmailSubscriptions,
  useListAuditLogEmailDeliveries,
  useCreateAuditLogEmailSubscription,
  useUpdateAuditLogEmailSubscription,
  useDeleteAuditLogEmailSubscription,
  type AuditLogEntry,
  type AuditLogEmailSubscription,
  type AuditLogEmailDelivery,
  type ExportAuditLogCsvParams,
  type ExportAuditLogPdfParams,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { PageHeader } from "@/components/layout";
import { useAuthContext } from "@/components/auth-provider";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/lib/i18n";
import { ChevronDown, ChevronRight, Download, ShieldAlert, Undo2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { format } from "date-fns";

const ENTITY_OPTIONS = [
  "leads", "jobs", "estimates", "invoices", "clients", "workers",
  "schedule", "materials", "expenses", "photos", "documents",
  "notifications", "bookkeeping",
];

const ACTION_OPTIONS: Array<"create" | "update" | "delete"> = ["create", "update", "delete"];

function actionFromMethod(method: string): "create" | "update" | "delete" | "other" {
  if (method === "POST") return "create";
  if (method === "PUT" || method === "PATCH") return "update";
  if (method === "DELETE") return "delete";
  return "other";
}

function actionBadgeClass(action: ReturnType<typeof actionFromMethod>): string {
  switch (action) {
    case "create": return "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300";
    case "update": return "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300";
    case "delete": return "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300";
    default: return "bg-muted text-muted-foreground";
  }
}

function roleBadgeClass(role: string | null | undefined): string {
  switch (role) {
    case "admin": return "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300";
    case "project_manager": return "bg-purple-200 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300";
    case "foreman": return "bg-orange-200 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300";
    case "member": return "bg-gray-200 text-gray-800 dark:bg-gray-800 dark:text-gray-200";
    default: return "bg-muted text-muted-foreground";
  }
}

function roleLabel(t: (k: string) => string, role: string | null | undefined, actorType: string | null | undefined): string {
  if (role === "admin") return t("audit.role.admin");
  if (role === "project_manager") return t("audit.role.project_manager");
  if (role === "foreman") return t("audit.role.foreman");
  if (role === "member") return t("audit.role.member");
  if (actorType === "worker") return t("audit.role.member");
  if (actorType === "admin") return t("audit.role.admin");
  return role ?? actorType ?? "—";
}

function isStructuredChanges(c: unknown): c is { before: unknown; after: unknown; diff: Record<string, [unknown, unknown]> } {
  return !!c && typeof c === "object" && "diff" in (c as object);
}

function formatVal(v: unknown): string {
  if (v == null) return "—";
  if (typeof v === "string") return v.length > 200 ? v.slice(0, 200) + "…" : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

function ChangesView({ row, t }: { row: AuditLogEntry; t: (k: string) => string }) {
  const c = row.changes;
  if (c == null) {
    return <p className="text-xs italic text-muted-foreground">{t("audit.noDetails")}</p>;
  }
  if (isStructuredChanges(c)) {
    const entries = Object.entries(c.diff ?? {});
    if (entries.length === 0) {
      return <p className="text-xs italic text-muted-foreground">{t("audit.noFieldChanges")}</p>;
    }
    return (
      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t("audit.fieldChanges")}</p>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="py-1 pr-3 font-medium">{t("audit.col.field")}</th>
              <th className="py-1 pr-3 font-medium">{t("audit.col.before")}</th>
              <th className="py-1 font-medium">{t("audit.col.after")}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(([field, vals]) => {
              const [oldV, newV] = vals;
              return (
                <tr key={field} className="align-top border-t border-border/40">
                  <td className="py-1 pr-3 font-mono text-foreground">{field}</td>
                  <td className="py-1 pr-3 font-mono text-muted-foreground line-through decoration-red-400/60">{formatVal(oldV)}</td>
                  <td className="py-1 font-mono text-foreground">{formatVal(newV)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <pre className="text-xs whitespace-pre-wrap break-words font-mono text-muted-foreground max-h-96 overflow-auto">
      {JSON.stringify(c, null, 2)}
    </pre>
  );
}

// Whether this row's action can be auto-undone. We support undo for
// creates and updates on tracked entities; deletes are intentionally
// out of scope (re-inserting deleted rows with their FK chains is
// unsafe). The backend rejects unsupported cases too; this just
// controls whether to show the button.
const UNDOABLE_ENTITIES = new Set([
  "leads", "jobs", "clients", "estimates", "invoices",
  "materials", "schedule", "workers", "notifications",
]);

function isUndoable(row: AuditLogEntry): boolean {
  if (!row.entity || !row.entityId) return false;
  if (!UNDOABLE_ENTITIES.has(row.entity)) return false;
  if (row.method === "POST") return true;
  if (row.method === "PUT" || row.method === "PATCH") {
    const c = row.changes;
    return !!c && typeof c === "object" && "before" in (c as object) && (c as { before: unknown }).before != null;
  }
  return false;
}

function Row({ row, t, onUndoRequest }: { row: AuditLogEntry; t: (k: string) => string; onUndoRequest: (row: AuditLogEntry) => void }) {
  const [open, setOpen] = useState(false);
  const action = actionFromMethod(row.method);
  const when = (() => {
    try { return format(new Date(row.createdAt), "MMM d, yyyy h:mm a"); }
    catch { return row.createdAt; }
  })();
  const target = row.entityId
    ? `${row.entity ?? ""}#${row.entityId}`
    : (row.entity ?? row.path);
  const hasDetails = row.changes != null;

  return (
    <>
      <tr className="border-b border-border hover:bg-muted/30">
        <td className="px-4 py-3 text-sm whitespace-nowrap text-muted-foreground">{when}</td>
        <td className="px-4 py-3 text-sm">
          <div className="flex flex-col">
            <span className="font-medium text-foreground">{row.actorLabel ?? "—"}</span>
            <Badge className={`${roleBadgeClass(row.actorRole)} mt-1 w-fit text-[10px] uppercase tracking-wide`} variant="secondary">
              {roleLabel(t, row.actorRole, row.actorType)}
            </Badge>
          </div>
        </td>
        <td className="px-4 py-3 text-sm">
          <div className="flex items-center gap-2">
            <Badge className={actionBadgeClass(action)} variant="secondary">{row.method}</Badge>
            <span className="text-foreground">{row.summary}</span>
          </div>
        </td>
        <td className="px-4 py-3 text-sm font-mono text-muted-foreground">{target}</td>
        <td className="px-4 py-3 text-sm text-right">
          <div className="flex items-center justify-end gap-1">
            {isUndoable(row) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onUndoRequest(row)}
                title={t("audit.undo")}
              >
                <Undo2 className="h-4 w-4 mr-1" />
                {t("audit.undo")}
              </Button>
            )}
            {hasDetails ? (
              <Button variant="ghost" size="sm" onClick={() => setOpen((o) => !o)}>
                {open ? <ChevronDown className="h-4 w-4 mr-1" /> : <ChevronRight className="h-4 w-4 mr-1" />}
                {open ? t("audit.detailsCollapse") : t("audit.detailsExpand")}
              </Button>
            ) : (
              !isUndoable(row) && <span className="text-xs text-muted-foreground italic">—</span>
            )}
          </div>
        </td>
      </tr>
      {open && hasDetails && (
        <tr className="bg-muted/20">
          <td colSpan={5} className="px-4 py-3">
            <ChangesView row={row} t={t} />
            <div className="mt-2 text-[11px] text-muted-foreground">
              {row.path} · status {row.statusCode}{row.ipAddress ? ` · ${row.ipAddress}` : ""}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function deliveryStatusBadgeClass(status: string): string {
  if (status === "success") return "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300";
  if (status === "failed") return "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300";
  return "bg-muted text-muted-foreground";
}

function formatDeliveryWhen(iso: string): string {
  try { return format(new Date(iso), "MMM d, yyyy h:mm a"); }
  catch { return iso; }
}

function formatDeliveryWindow(d: AuditLogEmailDelivery): string | null {
  if (!d.windowStart || !d.windowEnd) return null;
  try {
    const a = format(new Date(d.windowStart), "MMM d");
    const b = format(new Date(d.windowEnd), "MMM d");
    return `${a} – ${b}`;
  } catch {
    return null;
  }
}

function DeliveryHistory({ subscriptionId, t }: { subscriptionId: number; t: (k: string) => string }) {
  const { data, isLoading, isError } = useListAuditLogEmailDeliveries(subscriptionId);
  const rows = data?.deliveries ?? [];
  if (isLoading) {
    return <p className="text-xs text-muted-foreground">{t("audit.email.history.loading")}</p>;
  }
  if (isError) {
    return <p className="text-xs text-destructive">{t("audit.email.history.error")}</p>;
  }
  if (rows.length === 0) {
    return <p className="text-xs italic text-muted-foreground">{t("audit.email.history.empty")}</p>;
  }
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => {
        const window = formatDeliveryWindow(r);
        const statusLabel = r.status === "success"
          ? t("audit.email.history.success")
          : r.status === "failed"
            ? t("audit.email.history.failed")
            : r.status;
        return (
          <li key={r.id} className="flex flex-col gap-0.5 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge className={deliveryStatusBadgeClass(r.status)} variant="secondary">
                {statusLabel}
              </Badge>
              <span className="text-muted-foreground">{formatDeliveryWhen(r.attemptedAt)}</span>
              {window && (
                <span className="text-muted-foreground">· {t("audit.email.history.window")}: {window}</span>
              )}
              {r.rowCount != null && (
                <span className="text-muted-foreground">
                  · {r.rowCount} {r.rowCount === 1 ? t("audit.email.history.row") : t("audit.email.history.rows")}
                </span>
              )}
            </div>
            {r.error && (
              <span className="text-destructive break-words pl-1">{r.error}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const DAY_OF_WEEK_KEYS = [
  "audit.day.sun", "audit.day.mon", "audit.day.tue", "audit.day.wed",
  "audit.day.thu", "audit.day.fri", "audit.day.sat",
];

type SubscriptionEditState = {
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  entities: string[];
  actions: string[];
  subjectPrefix: string;
  bodyNote: string;
};

function initialEditState(sub: AuditLogEmailSubscription): SubscriptionEditState {
  return {
    dayOfWeek: sub.dayOfWeek ?? null,
    dayOfMonth: sub.dayOfMonth ?? null,
    entities: sub.entities ?? [],
    actions: sub.actions ?? [],
    subjectPrefix: sub.subjectPrefix ?? "",
    bodyNote: sub.bodyNote ?? "",
  };
}

function SubscriptionEditor({
  sub,
  t,
  onSave,
  saving,
  onCancel,
}: {
  sub: AuditLogEmailSubscription;
  t: (k: string) => string;
  onSave: (state: SubscriptionEditState) => Promise<void>;
  saving: boolean;
  onCancel: () => void;
}) {
  const [state, setState] = useState<SubscriptionEditState>(() => initialEditState(sub));

  const toggleEntity = (e: string) => setState((s) => ({
    ...s,
    entities: s.entities.includes(e) ? s.entities.filter((x) => x !== e) : [...s.entities, e],
  }));
  const toggleAction = (a: string) => setState((s) => ({
    ...s,
    actions: s.actions.includes(a) ? s.actions.filter((x) => x !== a) : [...s.actions, a],
  }));

  return (
    <div className="px-4 py-3 bg-muted/20 border-t border-border space-y-3 text-sm">
      {sub.frequency === "weekly" ? (
        <div>
          <Label className="text-xs">{t("audit.email.dayOfWeek")}</Label>
          <Select
            value={state.dayOfWeek == null ? "__any" : String(state.dayOfWeek)}
            onValueChange={(v) => setState((s) => ({ ...s, dayOfWeek: v === "__any" ? null : Number(v) }))}
          >
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__any">{t("audit.email.dayOfWeek.any")}</SelectItem>
              {DAY_OF_WEEK_KEYS.map((key, idx) => (
                <SelectItem key={idx} value={String(idx)}>{t(key)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <div>
          <Label className="text-xs" htmlFor={`audit-dom-${sub.id}`}>{t("audit.email.dayOfMonth")}</Label>
          <Input
            id={`audit-dom-${sub.id}`}
            type="number"
            min={1}
            max={31}
            className="w-32"
            value={state.dayOfMonth ?? ""}
            placeholder={t("audit.email.dayOfMonth.any")}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === "") return setState((s) => ({ ...s, dayOfMonth: null }));
              const n = Number(raw);
              if (Number.isInteger(n) && n >= 1 && n <= 31) setState((s) => ({ ...s, dayOfMonth: n }));
            }}
          />
          <p className="text-[11px] text-muted-foreground mt-1">{t("audit.email.dayOfMonth.help")}</p>
        </div>
      )}

      <div>
        <Label className="text-xs">{t("audit.email.entitiesFilter")}</Label>
        <div className="flex flex-wrap gap-2 mt-1">
          {ENTITY_OPTIONS.map((e) => (
            <label key={e} className="flex items-center gap-1.5 px-2 py-1 rounded-md border border-border bg-background text-xs cursor-pointer">
              <Checkbox checked={state.entities.includes(e)} onCheckedChange={() => toggleEntity(e)} />
              <span>{t(`audit.entity.${e}`)}</span>
            </label>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground mt-1">{t("audit.email.entitiesFilter.help")}</p>
      </div>

      <div>
        <Label className="text-xs">{t("audit.email.actionsFilter")}</Label>
        <div className="flex flex-wrap gap-2 mt-1">
          {ACTION_OPTIONS.map((a) => (
            <label key={a} className="flex items-center gap-1.5 px-2 py-1 rounded-md border border-border bg-background text-xs cursor-pointer">
              <Checkbox checked={state.actions.includes(a)} onCheckedChange={() => toggleAction(a)} />
              <span>{t(`audit.filter.action.${a}`)}</span>
            </label>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground mt-1">{t("audit.email.actionsFilter.help")}</p>
      </div>

      <div>
        <Label className="text-xs" htmlFor={`audit-subj-${sub.id}`}>{t("audit.email.subjectPrefix")}</Label>
        <Input
          id={`audit-subj-${sub.id}`}
          type="text"
          maxLength={80}
          value={state.subjectPrefix}
          onChange={(e) => setState((s) => ({ ...s, subjectPrefix: e.target.value }))}
          placeholder={t("audit.email.subjectPrefix.placeholder")}
        />
      </div>

      <div>
        <Label className="text-xs" htmlFor={`audit-note-${sub.id}`}>{t("audit.email.bodyNote")}</Label>
        <Textarea
          id={`audit-note-${sub.id}`}
          rows={3}
          maxLength={2000}
          value={state.bodyNote}
          onChange={(e) => setState((s) => ({ ...s, bodyNote: e.target.value }))}
          placeholder={t("audit.email.bodyNote.placeholder")}
        />
      </div>

      <div className="flex justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          {t("audit.email.editCancel")}
        </Button>
        <Button size="sm" onClick={() => void onSave(state)} disabled={saving}>
          {saving ? t("audit.email.saving") : t("audit.email.save")}
        </Button>
      </div>
    </div>
  );
}

function EmailSubscriptionsCard({ t }: { t: (k: string) => string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading } = useListAuditLogEmailSubscriptions();
  const createMutation = useCreateAuditLogEmailSubscription();
  const updateMutation = useUpdateAuditLogEmailSubscription();
  const deleteMutation = useDeleteAuditLogEmailSubscription();
  const [email, setEmail] = useState("");
  const [frequency, setFrequency] = useState<"weekly" | "monthly">("weekly");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [historyOpenId, setHistoryOpenId] = useState<number | null>(null);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/audit-log/email-subscriptions"] });
  };

  const showError = (err: unknown, fallbackKey: string) => {
    const msg = (err as { data?: { error?: string }; response?: { data?: { error?: string } } })?.data?.error
      ?? (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
    toast({ title: msg ?? t(fallbackKey), variant: "destructive" });
  };

  const onAdd = async () => {
    const trimmed = email.trim();
    if (!trimmed) return;
    try {
      await createMutation.mutateAsync({ data: { email: trimmed, frequency } });
      setEmail("");
      await refresh();
      toast({ title: t("audit.email.added") });
    } catch (err) {
      showError(err, "audit.email.addError");
    }
  };

  const onToggle = async (sub: AuditLogEmailSubscription) => {
    try {
      await updateMutation.mutateAsync({ id: sub.id, data: { enabled: !sub.enabled } });
      await refresh();
    } catch (err) {
      showError(err, "audit.email.updateError");
    }
  };

  const onChangeFrequency = async (sub: AuditLogEmailSubscription, value: "weekly" | "monthly") => {
    try {
      await updateMutation.mutateAsync({ id: sub.id, data: { frequency: value } });
      await refresh();
    } catch (err) {
      showError(err, "audit.email.updateError");
    }
  };

  const onDelete = async (sub: AuditLogEmailSubscription) => {
    try {
      await deleteMutation.mutateAsync({ id: sub.id });
      await refresh();
      toast({ title: t("audit.email.removed") });
    } catch (err) {
      showError(err, "audit.email.removeError");
    }
  };

  const onSaveEdit = async (sub: AuditLogEmailSubscription, state: SubscriptionEditState) => {
    try {
      await updateMutation.mutateAsync({
        id: sub.id,
        data: {
          dayOfWeek: sub.frequency === "weekly" ? state.dayOfWeek : null,
          dayOfMonth: sub.frequency === "monthly" ? state.dayOfMonth : null,
          entities: state.entities.length > 0 ? state.entities : null,
          actions: (state.actions.length > 0 ? state.actions : null) as ("create" | "update" | "delete")[] | null,
          subjectPrefix: state.subjectPrefix.trim() || null,
          bodyNote: state.bodyNote.trim() || null,
        },
      });
      await refresh();
      setEditingId(null);
      toast({ title: t("audit.email.saved") });
    } catch (err) {
      showError(err, "audit.email.updateError");
    }
  };

  const subs = data?.subscriptions ?? [];

  const formatCadence = (sub: AuditLogEmailSubscription): string => {
    if (sub.frequency === "weekly") {
      if (sub.dayOfWeek != null) return `${t("audit.email.frequency.weekly")} · ${t(DAY_OF_WEEK_KEYS[sub.dayOfWeek]!)}`;
      return t("audit.email.frequency.weekly");
    }
    if (sub.dayOfMonth != null) return `${t("audit.email.frequency.monthly")} · ${t("audit.email.dayOfMonth.short")} ${sub.dayOfMonth}`;
    return t("audit.email.frequency.monthly");
  };

  return (
    <Card>
      <CardContent className="pt-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold">{t("audit.email.title")}</h3>
          <p className="text-xs text-muted-foreground mt-1">{t("audit.email.description")}</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-[1fr_180px_auto] gap-3 items-end">
          <div>
            <Label htmlFor="audit-email-input">{t("audit.email.address")}</Label>
            <Input
              id="audit-email-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t("audit.email.placeholder")}
            />
          </div>
          <div>
            <Label>{t("audit.email.frequency")}</Label>
            <Select value={frequency} onValueChange={(v) => setFrequency(v as "weekly" | "monthly")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="weekly">{t("audit.email.frequency.weekly")}</SelectItem>
                <SelectItem value="monthly">{t("audit.email.frequency.monthly")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button onClick={() => void onAdd()} disabled={!email.trim() || createMutation.isPending}>
            {createMutation.isPending ? t("audit.email.adding") : t("audit.email.add")}
          </Button>
        </div>

        {isLoading ? (
          <p className="text-sm text-muted-foreground">{t("audit.email.loading")}</p>
        ) : subs.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">{t("audit.email.empty")}</p>
        ) : (
          <ul className="divide-y divide-border border border-border rounded-md">
            {subs.map((sub) => {
              const isEditing = editingId === sub.id;
              const isHistoryOpen = historyOpenId === sub.id;
              return (
                <li key={sub.id}>
                  <div className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                    <div className="flex-1 min-w-[200px]">
                      <div className="font-medium truncate">{sub.email}</div>
                      <div className="text-xs text-muted-foreground">
                        {formatCadence(sub)}
                        {" · "}
                        {sub.lastSentAt
                          ? `${t("audit.email.lastSent")}: ${format(new Date(sub.lastSentAt), "yyyy-MM-dd HH:mm")}`
                          : t("audit.email.neverSent")}
                      </div>
                    </div>
                    <Select value={sub.frequency} onValueChange={(v) => void onChangeFrequency(sub, v as "weekly" | "monthly")}>
                      <SelectTrigger className="w-32"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="weekly">{t("audit.email.frequency.weekly")}</SelectItem>
                        <SelectItem value="monthly">{t("audit.email.frequency.monthly")}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setHistoryOpenId(isHistoryOpen ? null : sub.id)}
                    >
                      {isHistoryOpen
                        ? <ChevronDown className="h-4 w-4 mr-1" />
                        : <ChevronRight className="h-4 w-4 mr-1" />}
                      {t("audit.email.history.toggle")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditingId(isEditing ? null : sub.id)}
                    >
                      {isEditing ? t("audit.email.editClose") : t("audit.email.edit")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void onToggle(sub)}
                      disabled={updateMutation.isPending}
                    >
                      {sub.enabled ? t("audit.email.pause") : t("audit.email.resume")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void onDelete(sub)}
                      disabled={deleteMutation.isPending}
                    >
                      {t("audit.email.remove")}
                    </Button>
                  </div>
                  {isHistoryOpen && (
                    <div className="px-3 pb-2 pl-5 border-l-2 border-border ml-3">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                        {t("audit.email.history.title")}
                      </p>
                      <DeliveryHistory subscriptionId={sub.id} t={t} />
                    </div>
                  )}
                  {isEditing && (
                    <SubscriptionEditor
                      sub={sub}
                      t={t}
                      onSave={(state) => onSaveEdit(sub, state)}
                      saving={updateMutation.isPending}
                      onCancel={() => setEditingId(null)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export default function AuditLog() {
  const t = useT();
  const [, setLocation] = useLocation();
  // The API endpoint is the authoritative gate (returns 403 to any
  // worker-token request). We mirror it on the client by trusting the
  // `verifiedPortal === "admin"` signal that the rest of the app uses
  // for admin chrome — workers never get this set, so the gate cannot
  // be flipped by a stale localStorage entry.
  const { verifiedPortal } = useAuthContext();
  const allowed = verifiedPortal === "admin";

  // Initial filters can be seeded from the URL search string so deep
  // links (e.g. the "View audit log for this run" link surfaced by
  // the Settings orphan-repair toast) land on a pre-filtered view.
  // Only `q`, `from`, and `to` are honored — that's enough to scope a
  // single repair run without re-implementing the full filter UI in
  // the URL.
  const initialUrlParams = (() => {
    if (typeof window === "undefined") return { q: "", from: null as string | null, to: null as string | null };
    const sp = new URLSearchParams(window.location.search);
    return {
      q: sp.get("q") ?? "",
      from: sp.get("from"),
      to: sp.get("to"),
    };
  })();
  const [q, setQ] = useState(initialUrlParams.q);
  const [entities, setEntities] = useState<string[]>([]);
  const [action, setAction] = useState<string>("__all");
  const [actorId, setActorId] = useState<string>("__all");
  const [from, setFrom] = useState<string>(() => {
    if (initialUrlParams.from) return initialUrlParams.from;
    // When opened via a repair-run deep link, default the date floor
    // to 1 day ago so the new audit rows are guaranteed to be in
    // range without the admin having to widen "From" manually.
    if (initialUrlParams.q) {
      const d = new Date();
      d.setDate(d.getDate() - 1);
      return d.toISOString().slice(0, 10);
    }
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  });
  const [to, setTo] = useState<string>(initialUrlParams.to ?? "");
  const [pages, setPages] = useState<AuditLogEntry[][]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  const params = useMemo(() => {
    const p: {
      from?: string; to?: string; q?: string; entity?: string[]; action?: "create" | "update" | "delete";
      actorId?: string; cursor?: string; limit?: number;
    } = { limit: 50 };
    if (from) p.from = new Date(from + "T00:00:00").toISOString();
    if (to) p.to = new Date(to + "T23:59:59").toISOString();
    if (q.trim()) p.q = q.trim();
    if (entities.length > 0) p.entity = entities;
    if (action !== "__all") p.action = action as "create" | "update" | "delete";
    if (actorId !== "__all") p.actorId = actorId;
    if (cursor) p.cursor = cursor;
    return p;
  }, [from, to, q, entities, action, actorId, cursor]);

  const { data, isLoading, isError, refetch } = useListAuditLog(params, {
    query: { staleTime: 0, enabled: allowed },
  });

  const { data: actorData } = useListAuditLogActors({
    query: { enabled: allowed, staleTime: 60_000 },
  });

  const queryClient = useQueryClient();
  const { toast } = useToast();
  const undoMutation = useUndoAuditLogEntry();
  const [undoTarget, setUndoTarget] = useState<AuditLogEntry | null>(null);

  const onUndoConfirm = async () => {
    const target = undoTarget;
    if (!target) return;
    try {
      await undoMutation.mutateAsync({ id: target.id });
      toast({ title: t("audit.undoSuccess") });
      setPages([]);
      setCursor(undefined);
      await queryClient.invalidateQueries();
    } catch (err) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast({ title: msg ?? t("audit.undoError"), variant: "destructive" });
    } finally {
      setUndoTarget(null);
    }
  };

  const allRows = useMemo(() => {
    const seen = new Set<number>();
    const out: AuditLogEntry[] = [];
    const stack = [...pages, data?.rows ?? []];
    for (const page of stack) {
      for (const r of page) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(r);
      }
    }
    return out;
  }, [pages, data]);

  const exportParams = useMemo(() => {
    const p: ExportAuditLogCsvParams & ExportAuditLogPdfParams = {};
    if (from) p.from = new Date(from + "T00:00:00").toISOString();
    if (to) p.to = new Date(to + "T23:59:59").toISOString();
    if (q.trim()) p.q = q.trim();
    if (entities.length > 0) p.entity = entities;
    if (action !== "__all") p.action = action as "create" | "update" | "delete";
    if (actorId !== "__all") p.actorId = actorId;
    return p;
  }, [from, to, q, entities, action, actorId]);

  const exportUrl = useMemo(() => getExportAuditLogCsvUrl(exportParams), [exportParams]);

  const [pdfDownloading, setPdfDownloading] = useState(false);
  const onExportPdf = async () => {
    setPdfDownloading(true);
    try {
      const blob = await exportAuditLogPdf(exportParams);
      // Browsers won't navigate to a Blob URL the way they do for a
      // server-served file, so trigger an in-page download instead.
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
      a.download = `audit-log-${stamp}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      // The generated client throws on non-2xx responses; pull the
      // server-supplied message out for 413 (too many rows) etc.
      const e = err as { status?: number; data?: { error?: string }; response?: { data?: { error?: string } } };
      const msg = e?.data?.error ?? e?.response?.data?.error;
      const isOverflow = e?.status === 413;
      toast({
        title: msg ?? (isOverflow ? t("audit.exportPdfTooBig") : t("audit.exportPdfError")),
        variant: "destructive",
      });
    } finally {
      setPdfDownloading(false);
    }
  };

  const onResetFilters = () => {
    setQ("");
    setEntities([]);
    setAction("__all");
    setActorId("__all");
    setFrom("");
    setTo("");
    setPages([]);
    setCursor(undefined);
  };

  const onLoadMore = () => {
    if (!data?.nextCursor) return;
    setPages((p) => [...p, data.rows]);
    setCursor(data.nextCursor ?? undefined);
  };

  const onFilterChange = () => {
    setPages([]);
    setCursor(undefined);
  };

  const toggleEntity = (e: string) => {
    setEntities((prev) => prev.includes(e) ? prev.filter((x) => x !== e) : [...prev, e]);
    onFilterChange();
  };

  const entityButtonLabel = entities.length === 0
    ? t("audit.filter.entity.all")
    : entities.length === 1
      ? t(`audit.entity.${entities[0]!}`)
      : `${entities.length} ${t("audit.filter.entity.selected")}`;

  if (!allowed) {
    return (
      <div className="space-y-6">
        <PageHeader title={t("audit.title")} description={t("audit.description")} />
        <Card>
          <CardContent className="py-12 flex flex-col items-center text-center gap-3">
            <ShieldAlert className="h-10 w-10 text-muted-foreground" />
            <p className="text-base font-medium">{t("audit.adminRequired")}</p>
            <Button onClick={() => setLocation("/")}>{t("audit.goBack")}</Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title={t("audit.title")} description={t("audit.description")} />

      <Card>
        <CardContent className="pt-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          <div className="lg:col-span-2">
            <Label htmlFor="audit-search">{t("audit.filter.search")}</Label>
            <Input
              id="audit-search"
              value={q}
              onChange={(e) => { setQ(e.target.value); onFilterChange(); }}
              placeholder={t("audit.filter.search")}
            />
          </div>
          <div>
            <Label htmlFor="audit-from">{t("audit.filter.from")}</Label>
            <Input id="audit-from" type="date" value={from} onChange={(e) => { setFrom(e.target.value); onFilterChange(); }} />
          </div>
          <div>
            <Label htmlFor="audit-to">{t("audit.filter.to")}</Label>
            <Input id="audit-to" type="date" value={to} onChange={(e) => { setTo(e.target.value); onFilterChange(); }} />
          </div>
          <div>
            <Label>{t("audit.filter.actor")}</Label>
            <Select value={actorId} onValueChange={(v) => { setActorId(v); onFilterChange(); }}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">{t("audit.filter.actor.all")}</SelectItem>
                {(actorData?.actors ?? []).map((a) => (
                  <SelectItem key={a.actorId} value={a.actorId}>
                    {a.actorLabel ?? a.actorId}
                    {a.actorRole ? ` · ${roleLabel(t, a.actorRole, a.actorType)}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label>{t("audit.filter.entity")}</Label>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" className="w-full justify-between font-normal">
                  <span className="truncate">{entityButtonLabel}</span>
                  <ChevronDown className="h-4 w-4 opacity-50 shrink-0" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-56 p-2" align="start">
                <div className="max-h-72 overflow-auto space-y-1">
                  {ENTITY_OPTIONS.map((e) => (
                    <label key={e} className="flex items-center gap-2 px-2 py-1.5 rounded-md cursor-pointer hover:bg-muted text-sm">
                      <Checkbox
                        checked={entities.includes(e)}
                        onCheckedChange={() => toggleEntity(e)}
                      />
                      <span>{t(`audit.entity.${e}`)}</span>
                    </label>
                  ))}
                </div>
                {entities.length > 0 && (
                  <div className="border-t border-border mt-2 pt-2">
                    <Button variant="ghost" size="sm" className="w-full" onClick={() => { setEntities([]); onFilterChange(); }}>
                      {t("audit.filter.clear")}
                    </Button>
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </div>
          <div>
            <Label>{t("audit.filter.action")}</Label>
            <Select value={action} onValueChange={(v) => { setAction(v); onFilterChange(); }}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">{t("audit.filter.action.all")}</SelectItem>
                {ACTION_OPTIONS.map((a) => (
                  <SelectItem key={a} value={a}>{t(`audit.filter.action.${a}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="sm:col-span-2 lg:col-span-6 flex justify-end gap-2">
            <Button variant="ghost" onClick={onResetFilters}>{t("audit.filter.reset")}</Button>
            <Button variant="outline" asChild>
              <a href={exportUrl} download>
                <Download className="h-4 w-4 mr-1" />
                {t("audit.exportCsv")}
              </a>
            </Button>
            <Button variant="outline" onClick={() => void onExportPdf()} disabled={pdfDownloading}>
              <Download className="h-4 w-4 mr-1" />
              {pdfDownloading ? t("audit.exportPdfRunning") : t("audit.exportPdf")}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          <table className="w-full text-left min-w-[720px]">
            <thead className="bg-muted/40">
              <tr className="border-b border-border">
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("audit.col.when")}</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("audit.col.who")}</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("audit.col.action")}</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("audit.col.target")}</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground text-right">{t("audit.col.details")}</th>
              </tr>
            </thead>
            <tbody>
              {allRows.map((r) => <Row key={r.id} row={r} t={t} onUndoRequest={setUndoTarget} />)}
              {!isLoading && allRows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-12 text-center text-sm text-muted-foreground">
                    {isError ? t("audit.errorLoad") : t("audit.empty")}
                  </td>
                </tr>
              )}
              {isLoading && allRows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-12 text-center text-sm text-muted-foreground">
                    {t("audit.loading")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <div className="flex justify-center gap-3">
        {isError && (
          <Button variant="outline" onClick={() => refetch()}>
            {t("audit.errorLoad")}
          </Button>
        )}
        {data?.nextCursor && !isLoading && (
          <Button variant="outline" onClick={onLoadMore}>{t("audit.loadMore")}</Button>
        )}
      </div>

      <EmailSubscriptionsCard t={t} />

      <AlertDialog open={!!undoTarget} onOpenChange={(o) => !o && !undoMutation.isPending && setUndoTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("audit.undoConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {undoTarget ? `${t("audit.undoConfirmBody")} ${undoTarget.summary}` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={undoMutation.isPending}>{t("audit.undoCancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); void onUndoConfirm(); }} disabled={undoMutation.isPending}>
              {undoMutation.isPending ? t("audit.undoRunning") : t("audit.undoConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
