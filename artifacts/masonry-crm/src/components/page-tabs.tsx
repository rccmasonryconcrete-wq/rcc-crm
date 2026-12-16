import type { ComponentType, ReactNode } from "react";
import { useLocation, useSearch } from "wouter";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export type PageTab = {
  value: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  render: () => ReactNode;
};

// One page made of several tabs, with the open tab kept in the address
// (?tab=...) so links and the back button land on the right tab.
export function PageTabs({ basePath, tabs }: { basePath: string; tabs: PageTab[] }) {
  const search = useSearch();
  const [, setLocation] = useLocation();
  const requested = new URLSearchParams(search).get("tab");
  const active = tabs.some((tb) => tb.value === requested) ? requested! : tabs[0].value;

  return (
    <Tabs
      value={active}
      onValueChange={(v) => setLocation(`${basePath}?tab=${v}`, { replace: true })}
    >
      <div className="overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0">
        <TabsList className="mb-4 rounded-xl bg-muted/60 p-1">
          {tabs.map(({ value, label, icon: Icon }) => (
            <TabsTrigger
              key={value}
              value={value}
              className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm"
              data-testid={`tab-${value}`}
            >
              <Icon className="h-4 w-4" /> {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {tabs.map((tb) => (
        <TabsContent key={tb.value} value={tb.value}>
          {active === tb.value ? tb.render() : null}
        </TabsContent>
      ))}
    </Tabs>
  );
}
