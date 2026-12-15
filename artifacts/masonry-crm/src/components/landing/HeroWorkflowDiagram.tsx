import { motion } from "framer-motion";
import { Map, Calculator, Send, CalendarCheck } from "lucide-react";

export function HeroWorkflowDiagram() {
  const isSSR = typeof window === 'undefined' || import.meta.env.SSR;

  const steps = [
    { id: 1, icon: Map, label: "Site Visit Logged", sub: "120ft Brick Veneer" },
    { id: 2, icon: Calculator, label: "Materials Calculated", sub: "18 bags mortar, 2 days" },
    { id: 3, icon: Send, label: "Quote Sent", sub: "$5,200 via SMS link" },
    { id: 4, icon: CalendarCheck, label: "Job Scheduled", sub: "Oct 12 - Foreman: Carlos" },
  ];

  return (
    <div className="w-full h-full bg-card rounded-2xl flex items-center justify-center p-6 relative overflow-hidden border border-border shadow-elevated">
      {/* grid background */}
      <svg className="absolute inset-0 w-full h-full opacity-[0.15] pointer-events-none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
        <pattern id="hero-grid" width="32" height="32" patternUnits="userSpaceOnUse">
          <path d="M 32 0 L 0 0 0 32" fill="none" stroke="currentColor" className="text-primary" strokeWidth="1"/>
        </pattern>
        <rect width="100%" height="100%" fill="url(#hero-grid)" />
      </svg>
      {/* Decorative gradient orb */}
      <div className="absolute top-1/4 -right-12 w-64 h-64 bg-primary/10 rounded-full blur-[64px] pointer-events-none" />
      <div className="absolute -bottom-12 -left-12 w-64 h-64 bg-primary/5 rounded-full blur-[64px] pointer-events-none" />

      <div className="relative z-10 w-full max-w-sm flex flex-col gap-4">
        {steps.map((step, i) => {
          const Icon = step.icon;
          return (
            <div key={step.id} className="relative">
              {/* Connecting line */}
              {i < steps.length - 1 && (
                <motion.div 
                  initial={isSSR ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: 0.4 + i * 0.15, duration: 0.4 }}
                  className="absolute left-[35px] top-full w-[2px] h-4 border-l-2 border-dashed border-border z-0" 
                />
              )}
              
              <motion.div 
                initial={isSSR ? false : { opacity: 0, y: 15 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.2 + i * 0.15, duration: 0.5, ease: "easeOut" }}
                className="relative z-10 flex items-center gap-4 p-4 rounded-xl border border-border bg-background shadow-sm hover:border-primary/30 transition-colors"
              >
                <div className="p-2.5 rounded-lg bg-muted text-muted-foreground">
                  <Icon className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="font-semibold text-foreground text-sm">{step.label}</h4>
                  <p className="text-xs text-muted-foreground">{step.sub}</p>
                </div>
              </motion.div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
