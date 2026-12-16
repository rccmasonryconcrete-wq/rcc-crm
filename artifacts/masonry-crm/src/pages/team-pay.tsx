import { Clock3, DollarSign } from "lucide-react";
import { useT } from "@/lib/i18n";
import { PageTabs } from "@/components/page-tabs";
import PayrollTab from "./payroll-tab";
import TimesheetsPage from "./timesheets";

// Team Pay: approve hours, then run payroll — the two steps side by side.
export default function TeamPay() {
  const t = useT();
  return (
    <PageTabs
      basePath="/team-pay"
      tabs={[
        { value: "timesheets", label: t("nav.timesheets"), icon: Clock3, render: () => <TimesheetsPage /> },
        { value: "payroll", label: t("nav.payroll"), icon: DollarSign, render: () => <PayrollTab /> },
      ]}
    />
  );
}
