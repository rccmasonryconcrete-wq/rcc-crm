import { motion } from "framer-motion";
import { Camera, Clock, CheckCircle2, MapPin, Globe } from "lucide-react";

export function CrewPortalDiagram() {
  const isSSR = typeof window === 'undefined' || import.meta.env.SSR;

  return (
    <div className="w-full h-full bg-secondary/30 rounded-2xl flex items-center justify-center p-6 relative overflow-hidden border border-border shadow-elevated">
       {/* Background decorative blob */}
       <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-48 md:w-64 h-48 md:h-64 bg-primary/10 rounded-full blur-[64px] pointer-events-none" />

       {/* Phone Frame */}
       <motion.div 
         initial={isSSR ? false : { opacity: 0, y: 30 }}
         whileInView={{ opacity: 1, y: 0 }}
         viewport={{ once: true }}
         transition={{ duration: 0.7, ease: "easeOut" }}
         className="relative w-full max-w-[260px] aspect-[1/2] md:aspect-[9/19] bg-background border-[6px] md:border-[8px] border-sidebar rounded-[32px] md:rounded-[40px] shadow-2xl overflow-hidden flex flex-col z-10"
       >
         {/* Top Notch */}
         <div className="absolute top-0 inset-x-0 h-5 md:h-6 flex justify-center z-20">
           <div className="w-24 md:w-32 h-full bg-sidebar rounded-b-xl"></div>
         </div>

         {/* Header */}
         <div className="pt-8 md:pt-10 pb-3 md:pb-4 px-4 bg-card border-b border-border flex justify-between items-center shrink-0">
            <div className="flex items-center gap-2">
               <div className="w-5 h-5 md:w-6 md:h-6 bg-primary rounded-md flex items-center justify-center text-primary-foreground font-bold text-[10px] md:text-xs">RCC</div>
               <span className="font-semibold text-xs md:text-sm">Crew App</span>
            </div>
            {/* Language Toggle */}
            <div className="flex items-center bg-muted rounded-full p-0.5 border border-border shadow-inner">
               <div className="px-1.5 md:px-2 py-0.5 md:py-1 bg-background rounded-full shadow-sm text-[9px] md:text-[10px] font-bold text-foreground">ES</div>
               <div className="px-1.5 md:px-2 py-0.5 md:py-1 text-[9px] md:text-[10px] font-medium text-muted-foreground">EN</div>
            </div>
         </div>

         {/* Content - Spanish UI */}
         <div className="flex-1 overflow-hidden p-4 space-y-4 relative bg-muted/30">
            
            <motion.div 
              initial={isSSR ? false : { opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.3 }}
            >
              <h3 className="text-[10px] md:text-xs text-muted-foreground uppercase tracking-wider font-semibold mb-2">Trabajo de Hoy</h3>
              <div className="bg-card border border-border rounded-xl p-3 shadow-sm relative overflow-hidden">
                 <div className="absolute top-0 left-0 w-1 h-full bg-primary"></div>
                 <h4 className="font-bold text-foreground text-xs md:text-sm mb-1">Muro de contención</h4>
                 <div className="flex items-start gap-1.5 text-muted-foreground text-[10px] md:text-xs mb-3">
                   <MapPin className="w-3 h-3 md:w-3.5 md:h-3.5 mt-0.5 shrink-0" />
                   <span className="leading-tight">123 Oak St, Norte<br/>Entrada por el patio</span>
                 </div>
                 <div className="flex gap-2">
                    <button className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 py-1.5 md:py-2 rounded-lg text-[10px] md:text-xs font-semibold flex justify-center items-center gap-1.5 shadow-sm">
                      <Clock className="w-3 h-3 md:w-3.5 md:h-3.5" /> Fichar
                    </button>
                    <button className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 py-1.5 md:py-2 rounded-lg text-[10px] md:text-xs font-semibold flex justify-center items-center gap-1.5 border border-border shadow-sm">
                      <Camera className="w-3 h-3 md:w-3.5 md:h-3.5" /> Fotos
                    </button>
                 </div>
              </div>
            </motion.div>

            <motion.div 
              initial={isSSR ? false : { opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.4 }}
            >
              <h3 className="text-[10px] md:text-xs text-muted-foreground uppercase tracking-wider font-semibold mb-2">Lista de Tareas</h3>
              <div className="space-y-1.5">
                 {[
                   { done: true, text: "Descargar materiales" },
                   { done: true, text: "Preparar mezcla" },
                   { done: false, text: "Colocar hileras base" },
                 ].map((task, i) => (
                   <div key={i} className="flex items-center gap-2.5 p-2 md:p-2.5 bg-card border border-border rounded-lg shadow-sm">
                      <div className={`w-4 h-4 md:w-5 md:h-5 rounded-md flex items-center justify-center shrink-0 ${task.done ? 'bg-primary text-primary-foreground' : 'border-2 border-muted-foreground/30'}`}>
                         {task.done && <CheckCircle2 className="w-3 h-3 md:w-3.5 md:h-3.5" />}
                      </div>
                      <span className={`text-[10px] md:text-xs ${task.done ? 'text-muted-foreground line-through decoration-muted-foreground/50' : 'text-foreground font-medium'}`}>{task.text}</span>
                   </div>
                 ))}
              </div>
            </motion.div>
         </div>

         {/* Bottom Nav */}
         <div className="h-12 md:h-14 bg-card border-t border-border flex justify-around items-center px-2 shrink-0">
            <div className="flex flex-col items-center justify-center text-primary w-12">
               <Clock className="w-4 h-4 md:w-5 md:h-5 mb-0.5" />
               <span className="text-[8px] md:text-[9px] font-semibold">Horario</span>
            </div>
            <div className="flex flex-col items-center justify-center text-muted-foreground w-12">
               <Camera className="w-4 h-4 md:w-5 md:h-5 mb-0.5" />
               <span className="text-[8px] md:text-[9px]">Fotos</span>
            </div>
            <div className="flex flex-col items-center justify-center text-muted-foreground w-12">
               <Globe className="w-4 h-4 md:w-5 md:h-5 mb-0.5" />
               <span className="text-[8px] md:text-[9px]">Idioma</span>
            </div>
         </div>
       </motion.div>
       
       {/* Decorative translation hint */}
       <motion.div 
         initial={isSSR ? false : { opacity: 0, scale: 0.8 }}
         whileInView={{ opacity: 1, scale: 1 }}
         viewport={{ once: true }}
         transition={{ delay: 0.8 }}
         className="absolute right-2 md:right-8 top-1/4 bg-foreground text-background px-3 py-2 md:px-4 md:py-3 rounded-xl shadow-xl border border-border/50 z-20 flex items-center gap-2 md:gap-3"
       >
         <div className="p-1 md:p-1.5 bg-background/20 rounded-md">
           <Globe className="w-4 h-4 md:w-5 md:h-5" />
         </div>
         <div>
            <p className="text-[9px] md:text-[10px] text-background/70 font-medium">Bilingual App</p>
            <p className="text-xs md:text-sm font-bold">English &harr; Español</p>
         </div>
       </motion.div>
    </div>
  );
}
