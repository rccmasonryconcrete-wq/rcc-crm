import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Loader2, Sparkles, Plus, Trash2, Printer, Save, RefreshCw } from "lucide-react";
import { apiGet, apiSend } from "@/lib/api";

type MaterialLineItem = { name: string; quantity: number; unit: string; unitPrice: number; total: number };
type LaborLineItem = { task: string; hours: number };

type Estimate = {
  id: number;
  status: "needs_input" | "ready";
  scopeDetails: string | null;
  questions: string[] | null;
  answers: string[] | null;
  materials: MaterialLineItem[] | null;
  materialsBudget: string | null;
  laborHours: string | null;
  laborBreakdown: LaborLineItem[] | null;
  summary: string | null;
  model: string | null;
  generatedAt: string | null;
};

type CrewMember = {
  workerId: number;
  workerName: string | null;
  classification: string;
  isPrimary: boolean;
  plannedHours: number | null;
};

type LeadLike = {
  id: number;
  firstName?: string | null;
  lastName?: string | null;
  address?: string | null;
  projectType?: string | null;
};

const money = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number.isFinite(n) ? n : 0);

export default function LeadEstimateDialog({
  lead,
  open,
  onOpenChange,
}: {
  lead: LeadLike;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [scope, setScope] = useState("");
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [answers, setAnswers] = useState<string[]>([]);

  const [materials, setMaterials] = useState<MaterialLineItem[]>([]);
  const [labor, setLabor] = useState<LaborLineItem[]>([]);
  const [summary, setSummary] = useState("");

  const [crew, setCrew] = useState<CrewMember[]>([]);
  const [crewHours, setCrewHours] = useState<Record<number, string>>({});
  const [savingCrew, setSavingCrew] = useState(false);

  const leadName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "Lead";

  const materialsBudget = useMemo(
    () => materials.reduce((s, m) => s + (Number.isFinite(m.total) ? m.total : 0), 0),
    [materials],
  );
  const totalHours = useMemo(
    () => labor.reduce((s, l) => s + (Number.isFinite(l.hours) ? l.hours : 0), 0),
    [labor],
  );

  function hydrateFromEstimate(est: Estimate | null) {
    setEstimate(est);
    if (est?.status === "ready") {
      setMaterials(est.materials ?? []);
      setLabor(est.laborBreakdown ?? []);
      setSummary(est.summary ?? "");
    }
    if (est?.status === "needs_input") {
      setAnswers((est.questions ?? []).map((_, i) => est.answers?.[i] ?? ""));
    }
  }

  async function loadCrew() {
    try {
      const res = await apiGet<{ crew: CrewMember[] }>(`/leads/${lead.id}/crew`);
      setCrew(res.crew);
      const map: Record<number, string> = {};
      for (const c of res.crew) map[c.workerId] = c.plannedHours != null ? String(c.plannedHours) : "";
      setCrewHours(map);
    } catch {
      // Crew is a secondary panel; ignore load failures silently.
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    setLoading(true);
    (async () => {
      try {
        const res = await apiGet<{ scopeDetails: string | null; estimate: Estimate | null }>(
          `/leads/${lead.id}/ai-estimate`,
        );
        if (cancelled) return;
        setScope(res.scopeDetails ?? "");
        hydrateFromEstimate(res.estimate);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load estimate");
      } finally {
        if (!cancelled) setLoading(false);
      }
      await loadCrew();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, lead.id]);

  async function generate(withAnswers?: string[]) {
    if (!scope.trim()) {
      setError("Add scope details first so the estimator has something to work with.");
      return;
    }
    setError(null);
    setGenerating(true);
    try {
      const res = await apiSend<{ estimate: Estimate }>(`/leads/${lead.id}/ai-estimate`, "POST", {
        scopeDetails: scope,
        answers: withAnswers,
      });
      hydrateFromEstimate(res.estimate);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to generate estimate");
    } finally {
      setGenerating(false);
    }
  }

  async function saveEdits() {
    setError(null);
    setSaving(true);
    try {
      const res = await apiSend<{ estimate: Estimate }>(`/leads/${lead.id}/ai-estimate`, "PUT", {
        materials,
        laborBreakdown: labor,
        summary,
      });
      hydrateFromEstimate(res.estimate);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save estimate");
    } finally {
      setSaving(false);
    }
  }

  async function saveCrewHours() {
    setSavingCrew(true);
    setError(null);
    try {
      const entries = crew.map((c) => ({
        workerId: c.workerId,
        plannedHours: parseFloat(crewHours[c.workerId] ?? "0") || 0,
      }));
      await apiSend(`/leads/${lead.id}/crew-hours`, "PUT", { entries });
      await loadCrew();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save crew hours");
    } finally {
      setSavingCrew(false);
    }
  }

  function updateMaterial(i: number, patch: Partial<MaterialLineItem>) {
    setMaterials((prev) =>
      prev.map((m, idx) => {
        if (idx !== i) return m;
        const next = { ...m, ...patch };
        next.total = Math.round((next.quantity || 0) * (next.unitPrice || 0) * 100) / 100;
        return next;
      }),
    );
  }

  function printEstimate() {
    const rows = materials
      .map(
        (m) =>
          `<tr><td>${escapeHtml(m.name)}</td><td style="text-align:right">${m.quantity}</td><td>${escapeHtml(
            m.unit,
          )}</td><td style="text-align:right">${money(m.unitPrice)}</td><td style="text-align:right">${money(
            m.total,
          )}</td></tr>`,
      )
      .join("");
    const laborRows = labor
      .map((l) => `<tr><td>${escapeHtml(l.task)}</td><td style="text-align:right">${l.hours}</td></tr>`)
      .join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Material & Labor — ${escapeHtml(
      leadName,
    )}</title><style>
      body{font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;padding:32px;max-width:800px;margin:0 auto}
      h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:24px 0 8px;border-bottom:2px solid #5C1A0B;padding-bottom:4px;color:#5C1A0B}
      .meta{color:#555;font-size:13px;margin-bottom:8px}
      table{width:100%;border-collapse:collapse;font-size:13px} th,td{padding:6px 8px;border-bottom:1px solid #ddd;text-align:left}
      th{background:#f5f5f5} tfoot td{font-weight:bold;border-top:2px solid #333}
      .summary{font-size:13px;color:#333;background:#faf7f5;padding:12px;border-radius:6px;margin-top:12px}
    </style></head><body>
      <h1>Material & Labor Estimate</h1>
      <div class="meta">${escapeHtml(leadName)}${lead.address ? " — " + escapeHtml(lead.address) : ""}${
      lead.projectType ? " — " + escapeHtml(lead.projectType) : ""
    }</div>
      <h2>Material Shopping List</h2>
      <table><thead><tr><th>Material</th><th style="text-align:right">Qty</th><th>Unit</th><th style="text-align:right">Unit Price</th><th style="text-align:right">Total</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5">No materials</td></tr>'}</tbody>
      <tfoot><tr><td colspan="4">Estimated Material Budget</td><td style="text-align:right">${money(
        materialsBudget,
      )}</td></tr></tfoot></table>
      <h2>Labor Hours</h2>
      <table><thead><tr><th>Task</th><th style="text-align:right">Hours</th></tr></thead>
      <tbody>${laborRows || '<tr><td colspan="2">No tasks</td></tr>'}</tbody>
      <tfoot><tr><td>Total Estimated Hours</td><td style="text-align:right">${totalHours}</td></tr></tfoot></table>
      ${summary ? `<div class="summary"><strong>Notes:</strong> ${escapeHtml(summary)}</div>` : ""}
    </body></html>`;
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 300);
  }

  const isReady = estimate?.status === "ready";
  const needsInput = estimate?.status === "needs_input";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-[#5C1A0B]" /> AI Material &amp; Labor Estimate
          </DialogTitle>
          <DialogDescription>{leadName}{lead.projectType ? ` — ${lead.projectType}` : ""}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="py-12 flex items-center justify-center text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin mr-2" /> Loading…
          </div>
        ) : (
          <div className="space-y-5">
            {error && (
              <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</div>
            )}

            {/* Scope input */}
            <div className="space-y-2">
              <Label htmlFor="scope">Scope of work</Label>
              <Textarea
                id="scope"
                data-testid="input-scope-details"
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                placeholder="Describe the job: dimensions, square footage, thickness, materials, finish, access/site conditions, etc. The more detail, the better the estimate."
                rows={4}
              />
              <div className="flex gap-2">
                <Button
                  onClick={() => void generate()}
                  disabled={generating || !scope.trim()}
                  className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                  data-testid="button-generate-estimate"
                >
                  {generating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 mr-2" />}
                  {estimate ? "Regenerate" : "Generate Estimate"}
                </Button>
              </div>
            </div>

            {/* Clarifying questions */}
            {needsInput && (estimate?.questions?.length ?? 0) > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3" data-testid="box-questions">
                <div className="flex items-center gap-2 text-amber-800 font-medium text-sm">
                  <Sparkles className="w-4 h-4" /> A few questions before the estimate
                </div>
                {(estimate?.questions ?? []).map((q, i) => (
                  <div key={i} className="space-y-1">
                    <Label className="text-sm text-amber-900">{q}</Label>
                    <Input
                      data-testid={`input-answer-${i}`}
                      value={answers[i] ?? ""}
                      onChange={(e) => setAnswers((prev) => prev.map((a, idx) => (idx === i ? e.target.value : a)))}
                      placeholder="Your answer"
                    />
                  </div>
                ))}
                <Button
                  onClick={() => void generate(answers)}
                  disabled={generating}
                  className="bg-amber-600 hover:bg-amber-700 text-white"
                  data-testid="button-submit-answers"
                >
                  {generating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                  Submit answers &amp; generate
                </Button>
              </div>
            )}

            {/* Editable material list + labor */}
            {isReady && (
              <>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-sm">Material Shopping List</h3>
                    <Badge variant="secondary" data-testid="text-materials-budget">Budget: {money(materialsBudget)}</Badge>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-muted-foreground border-b">
                          <th className="py-1.5 pr-2 font-medium">Material</th>
                          <th className="py-1.5 px-1 font-medium w-16">Qty</th>
                          <th className="py-1.5 px-1 font-medium w-20">Unit</th>
                          <th className="py-1.5 px-1 font-medium w-24">Unit $</th>
                          <th className="py-1.5 px-1 font-medium w-24 text-right">Total</th>
                          <th className="w-8"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {materials.map((m, i) => (
                          <tr key={i} className="border-b border-border/50" data-testid={`row-material-${i}`}>
                            <td className="py-1 pr-2">
                              <Input value={m.name} onChange={(e) => updateMaterial(i, { name: e.target.value })} className="h-8" />
                            </td>
                            <td className="py-1 px-1">
                              <Input type="number" value={m.quantity} onChange={(e) => updateMaterial(i, { quantity: parseFloat(e.target.value) || 0 })} className="h-8" />
                            </td>
                            <td className="py-1 px-1">
                              <Input value={m.unit} onChange={(e) => updateMaterial(i, { unit: e.target.value })} className="h-8" />
                            </td>
                            <td className="py-1 px-1">
                              <Input type="number" value={m.unitPrice} onChange={(e) => updateMaterial(i, { unitPrice: parseFloat(e.target.value) || 0 })} className="h-8" />
                            </td>
                            <td className="py-1 px-1 text-right tabular-nums">{money(m.total)}</td>
                            <td className="py-1">
                              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setMaterials((prev) => prev.filter((_, idx) => idx !== i))} data-testid={`button-remove-material-${i}`}>
                                <Trash2 className="w-3.5 h-3.5 text-muted-foreground" />
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setMaterials((prev) => [...prev, { name: "", quantity: 1, unit: "each", unitPrice: 0, total: 0 }])} data-testid="button-add-material">
                    <Plus className="w-3.5 h-3.5 mr-1.5" /> Add material
                  </Button>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-sm">Labor Hours</h3>
                    <Badge variant="secondary" data-testid="text-total-hours">Total: {totalHours} hrs</Badge>
                  </div>
                  <div className="space-y-1.5">
                    {labor.map((l, i) => (
                      <div key={i} className="flex items-center gap-2" data-testid={`row-labor-${i}`}>
                        <Input value={l.task} onChange={(e) => setLabor((prev) => prev.map((x, idx) => (idx === i ? { ...x, task: e.target.value } : x)))} className="h-8 flex-1" placeholder="Task" />
                        <Input type="number" value={l.hours} onChange={(e) => setLabor((prev) => prev.map((x, idx) => (idx === i ? { ...x, hours: parseFloat(e.target.value) || 0 } : x)))} className="h-8 w-24" />
                        <span className="text-xs text-muted-foreground">hrs</span>
                        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setLabor((prev) => prev.filter((_, idx) => idx !== i))} data-testid={`button-remove-labor-${i}`}>
                          <Trash2 className="w-3.5 h-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setLabor((prev) => [...prev, { task: "", hours: 0 }])} data-testid="button-add-labor">
                    <Plus className="w-3.5 h-3.5 mr-1.5" /> Add task
                  </Button>
                </div>

                {summary && (
                  <div className="text-sm text-muted-foreground bg-muted/50 rounded-lg p-3">
                    <span className="font-medium text-foreground">Notes: </span>
                    {summary}
                  </div>
                )}

                {/* Crew planned hours */}
                <div className="space-y-2">
                  <h3 className="font-semibold text-sm">Crew Hours</h3>
                  {crew.length === 0 ? (
                    <p className="text-xs text-muted-foreground">Assign workers to this job to plan per-worker hours. W2 hours flow into the Payroll Drafts tab.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {crew.map((c) => (
                        <div key={c.workerId} className="flex items-center gap-2" data-testid={`row-crew-${c.workerId}`}>
                          <span className="flex-1 text-sm truncate">
                            {c.workerName ?? `Worker #${c.workerId}`}
                            <Badge variant="outline" className="ml-2 text-[10px] uppercase">{c.classification}</Badge>
                            {c.isPrimary && <Badge variant="secondary" className="ml-1 text-[10px]">Lead</Badge>}
                          </span>
                          <Input type="number" value={crewHours[c.workerId] ?? ""} onChange={(e) => setCrewHours((prev) => ({ ...prev, [c.workerId]: e.target.value }))} className="h-8 w-24" placeholder="hrs" data-testid={`input-crew-hours-${c.workerId}`} />
                          <span className="text-xs text-muted-foreground">hrs</span>
                        </div>
                      ))}
                      <Button variant="outline" size="sm" onClick={() => void saveCrewHours()} disabled={savingCrew} data-testid="button-save-crew-hours">
                        {savingCrew ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Save className="w-3.5 h-3.5 mr-1.5" />}
                        Save crew hours
                      </Button>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap gap-2 pt-2 border-t">
                  <Button onClick={() => void saveEdits()} disabled={saving} className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white" data-testid="button-save-estimate">
                    {saving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Save className="w-4 h-4 mr-2" />}
                    Save changes
                  </Button>
                  <Button variant="outline" onClick={printEstimate} data-testid="button-print-estimate">
                    <Printer className="w-4 h-4 mr-2" /> Print shopping list
                  </Button>
                  <Button variant="ghost" onClick={() => void generate()} disabled={generating} data-testid="button-regenerate-estimate">
                    <RefreshCw className="w-4 h-4 mr-2" /> Regenerate
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
