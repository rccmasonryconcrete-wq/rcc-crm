import { motion } from "framer-motion";
import { Calculator, Package, LayoutGrid, Users } from "lucide-react";

export function EstimateCalculatorDiagram() {
  const isSSR = typeof window === 'undefined' || import.meta.env.SSR;

  return (
    <div className="w-full h-full bg-muted rounded-2xl flex flex-col items-center justify-center p-4 md:p-6 relative overflow-hidden border border-border shadow-elevated">
       <div className="absolute inset-0 opacity-[0.03] bg-[radial-gradient(circle_at_center,_var(--tw-gradient-stops))] from-foreground to-transparent pointer-events-none" />
       
       <div className="relative w-full max-w-md aspect-[4/3] flex items-center justify-center">
         
         {/* Background Blueprint SVG */}
         <motion.div 
           initial={isSSR ? false : { opacity: 0, scale: 0.95 }}
           whileInView={{ opacity: 1, scale: 1 }}
           viewport={{ once: true }}
           transition={{ duration: 0.6 }}
           className="absolute left-0 top-0 md:top-4 w-[85%] md:w-3/4 aspect-[3/2] bg-card border border-primary/20 rounded-xl shadow-sm p-4 text-primary"
         >
            <div className="flex justify-between items-center mb-2">
               <span className="text-[10px] md:text-xs font-semibold uppercase tracking-wider opacity-60">Wall Spec</span>
               <span className="text-[10px] md:text-xs font-mono opacity-60">W-01</span>
            </div>
            {/* SVG of a wall with dimensions */}
            <svg viewBox="0 0 200 120" className="w-full h-auto mt-2" aria-hidden="true" focusable="false">
               {/* Wall rectangle */}
               <rect x="20" y="20" width="160" height="80" fill="currentColor" fillOpacity="0.05" stroke="currentColor" strokeWidth="2" />
               {/* Brick lines horizontal */}
               <line x1="20" y1="40" x2="180" y2="40" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="20" y1="60" x2="180" y2="60" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="20" y1="80" x2="180" y2="80" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               {/* Some vertical brick lines */}
               <line x1="60" y1="20" x2="60" y2="40" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="100" y1="20" x2="100" y2="40" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="140" y1="20" x2="140" y2="40" stroke="currentColor" strokeWidth="1" opacity="0.3" />

               <line x1="40" y1="40" x2="40" y2="60" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="80" y1="40" x2="80" y2="60" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="120" y1="40" x2="120" y2="60" stroke="currentColor" strokeWidth="1" opacity="0.3" />
               <line x1="160" y1="40" x2="160" y2="60" stroke="currentColor" strokeWidth="1" opacity="0.3" />

               {/* Dimensions */}
               <line x1="20" y1="10" x2="180" y2="10" stroke="currentColor" strokeWidth="1" strokeDasharray="2 2" />
               <text x="100" y="7" textAnchor="middle" fontSize="6" fill="currentColor" fontWeight="bold">24' WIDTH</text>

               <line x1="10" y1="20" x2="10" y2="100" stroke="currentColor" strokeWidth="1" strokeDasharray="2 2" />
               <text x="-60" y="7" transform="rotate(-90)" textAnchor="middle" fontSize="6" fill="currentColor" fontWeight="bold">6' HEIGHT</text>
            </svg>
         </motion.div>

         {/* Foreground Calculator Result Card */}
         <motion.div 
           initial={isSSR ? false : { opacity: 0, x: 20, y: 20 }}
           whileInView={{ opacity: 1, x: 0, y: 0 }}
           viewport={{ once: true }}
           transition={{ duration: 0.6, delay: 0.2 }}
           className="absolute right-0 bottom-0 md:bottom-4 w-[90%] md:w-2/3 bg-background border border-border rounded-xl shadow-xl p-4 md:p-5"
         >
            <div className="flex items-center gap-3 mb-4 pb-4 border-b border-border">
              <div className="p-2 bg-primary text-primary-foreground rounded-lg">
                <Calculator className="w-4 h-4 md:w-5 md:h-5" />
              </div>
              <div>
                <h4 className="font-semibold text-sm md:text-base leading-tight">Estimate Generator</h4>
                <p className="text-[10px] md:text-xs text-muted-foreground mt-0.5">144 sq ft &bull; Brick Veneer</p>
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex justify-between items-center text-xs md:text-sm">
                <span className="text-muted-foreground flex items-center gap-2"><Package className="w-3.5 h-3.5 md:w-4 md:h-4 text-primary/70"/> Mortar (Type S)</span>
                <span className="font-mono font-medium text-foreground">18 Bags</span>
              </div>
              <div className="flex justify-between items-center text-xs md:text-sm">
                <span className="text-muted-foreground flex items-center gap-2"><LayoutGrid className="w-3.5 h-3.5 md:w-4 md:h-4 text-primary/70"/> Brick (Standard)</span>
                <span className="font-mono font-medium text-foreground">1,008 Units</span>
              </div>
              <div className="flex justify-between items-center text-xs md:text-sm">
                <span className="text-muted-foreground flex items-center gap-2"><Users className="w-3.5 h-3.5 md:w-4 md:h-4 text-primary/70"/> Crew Time</span>
                <span className="font-mono font-medium text-foreground">2 Days</span>
              </div>
            </div>

            <div className="mt-4 pt-4 border-t border-border flex justify-between items-center">
               <span className="font-semibold text-foreground text-sm md:text-base">Total Quote</span>
               <span className="font-bold text-primary text-base md:text-lg">$3,850.00</span>
            </div>
         </motion.div>

       </div>
    </div>
  );
}
