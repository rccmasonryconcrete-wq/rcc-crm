import { useEffect, useState } from "react";
import { Calculator } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { apiGet, apiSend } from "@/lib/api";
import type { CompanyPricing } from "@/lib/companyPricing";

type Field = "overheadPerDay" | "markupPercent" | "crewRatePerHour";
const FIELDS: { key: Field; labelKey: string; hintKey: string; placeholder: string }[] = [
  { key: "overheadPerDay", labelKey: "pricing.overhead", hintKey: "pricing.overheadHint", placeholder: "750" },
  { key: "markupPercent", labelKey: "pricing.markup", hintKey: "pricing.markupHint", placeholder: "25" },
  { key: "crewRatePerHour", labelKey: "pricing.crewRate", hintKey: "pricing.crewRateHint", placeholder: "70" },
];

// Settings → Estimating pricing. Blank = the calculators' built-in defaults.
export function PricingCard() {
  const t = useT();
  const { toast } = useToast();
  const [values, setValues] = useState<Record<Field, string>>({ overheadPerDay: "", markupPercent: "", crewRatePerHour: "" });
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    apiGet<CompanyPricing>("/company-pricing")
      .then((p) => {
        if (!p || typeof p !== "object") return;
        setValues({
          overheadPerDay: p.overheadPerDay != null ? String(p.overheadPerDay) : "",
          markupPercent: p.markupPercent != null ? String(p.markupPercent) : "",
          crewRatePerHour: p.crewRatePerHour != null ? String(p.crewRatePerHour) : "",
        });
        setLoaded(true);
      })
      .catch(() => {});
  }, []);

  if (!loaded) return null;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const body: Record<Field, number | null> = { overheadPerDay: null, markupPercent: null, crewRatePerHour: null };
    for (const f of FIELDS) {
      const raw = values[f.key].trim();
      if (raw === "") continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        toast({ title: t("pricing.invalid"), variant: "destructive" });
        return;
      }
      body[f.key] = n;
    }
    setSaving(true);
    try {
      await apiSend("/company-pricing", "PUT", body);
      toast({ title: t("pricing.saved") });
    } catch (err) {
      toast({ title: t("pricing.saveFailed"), description: err instanceof Error ? err.message : "", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border bg-card p-6 space-y-4" data-testid="pricing-card">
      <div className="flex items-center gap-3">
        <Calculator className="h-5 w-5 text-primary" />
        <h2 className="text-lg font-semibold">{t("pricing.title")}</h2>
      </div>
      <p className="text-sm text-muted-foreground">{t("pricing.desc")}</p>
      <form onSubmit={save} className="space-y-4">
        {FIELDS.map((f) => (
          <div key={f.key} className="space-y-2">
            <label className="text-sm font-medium">{t(f.labelKey)}</label>
            <Input
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              placeholder={f.placeholder}
              value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              className="max-w-[10rem]"
              data-testid={`input-pricing-${f.key}`}
            />
            <p className="text-xs text-muted-foreground">{t(f.hintKey)}</p>
          </div>
        ))}
        <Button type="submit" disabled={saving} data-testid="button-save-pricing">
          {saving ? t("pricing.saving") : t("pricing.save")}
        </Button>
      </form>
    </div>
  );
}
