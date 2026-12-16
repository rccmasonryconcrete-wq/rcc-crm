import { BarChart3, BookOpen, Receipt } from "lucide-react";
import { useT } from "@/lib/i18n";
import { PageTabs } from "@/components/page-tabs";
import PlReports from "./pl-reports";
import Bookkeeping from "./bookkeeping";
import TaxInformation from "./tax-information";

// Reports: profit & loss, day-to-day bookkeeping and tax info in one place.
export default function Reports() {
  const t = useT();
  return (
    <PageTabs
      basePath="/reports"
      tabs={[
        { value: "pl", label: t("nav.plReports"), icon: BarChart3, render: () => <PlReports /> },
        { value: "bookkeeping", label: t("nav.bookkeeping"), icon: BookOpen, render: () => <Bookkeeping /> },
        { value: "tax", label: t("nav.taxInfo"), icon: Receipt, render: () => <TaxInformation /> },
      ]}
    />
  );
}
