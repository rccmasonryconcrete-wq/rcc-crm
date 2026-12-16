import { Link } from "wouter";
import { motion } from "framer-motion";
import {
  ArrowRight,
  Calculator,
  CalendarDays,
  FileSignature,
  HardHat,
  Languages,
  LineChart,
  Wallet,
  CheckSquare,
  ShieldCheck,
  CheckCircle2,
  Menu,
  X
} from "lucide-react";
import { useState } from "react";
import { HeroWorkflowDiagram } from "../components/landing/HeroWorkflowDiagram";
import { EstimateCalculatorDiagram } from "../components/landing/EstimateCalculatorDiagram";
import { CrewPortalDiagram } from "../components/landing/CrewPortalDiagram";

// "Start free trial" opens the new-company signup (the portal chooser's
// "New Company" option). A full page load lets the auth provider pick it up.
function startTrial(e: React.MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  try { sessionStorage.setItem("portalChoice", "setup"); } catch { /* private mode */ }
  window.location.href = import.meta.env.BASE_URL || "/";
}

function FadeIn({ 
  children, 
  delay = 0, 
  className = "", 
  direction = "up" 
}: { 
  children: React.ReactNode, 
  delay?: number, 
  className?: string, 
  direction?: "up" | "left" | "right" | "none" 
}) {
  const directions = {
    up: { y: 24, x: 0 },
    left: { x: 24, y: 0 },
    right: { x: -24, y: 0 },
    none: { x: 0, y: 0 }
  };

  return (
    <motion.div
      // During build-time prerendering (SSG), skip the initial hidden state so
      // crawlers see fully visible content in the static HTML.
      initial={import.meta.env.SSR ? false : { opacity: 0, ...directions[direction] }}
      whileInView={{ opacity: 1, x: 0, y: 0 }}
      viewport={{ once: true, margin: "-50px" }}
      transition={{ duration: 0.6, delay, ease: "easeOut" }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export default function Landing() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const features = [
    {
      icon: Calculator,
      title: "AI Trade Calculators",
      description: "Built-in estimators for tuck-pointing, block, brick, concrete, and veneer. We calculate the mortar bags and crew-days so you don't have to guess."
    },
    {
      icon: FileSignature,
      title: "E-Signature Quotes",
      description: "Send professional quotes via text or email. Clients can sign straight from their phones, automatically moving the lead into your active pipeline."
    },
    {
      icon: CheckSquare,
      title: "Ready-to-Proceed Pipeline",
      description: "Checklists and urgency timers ensure no signed job goes stale. Instantly know what's blocking a start date and keep jobs moving."
    },
    {
      icon: CalendarDays,
      title: "Drag-and-Drop Scheduling",
      description: "A job calendar built for the trades. Easily assign crews, shift dates for weather delays, and keep the whole team synced in real-time."
    },
    {
      icon: Wallet,
      title: "Automated Financials",
      description: "Trigger automatic deposit requests when jobs are signed, and generate final invoices the moment the job is marked complete."
    },
    {
      icon: LineChart,
      title: "Payroll, Bookkeeping & P&L",
      description: "Track exact profitability on every job. Built-in payroll and P&L reports mean you always know your numbers without opening spreadsheets."
    }
  ];

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col font-sans overflow-x-hidden selection:bg-primary/20 selection:text-primary">
      {/* Header */}
      <header className="fixed top-0 w-full z-50 px-6 py-4 md:px-12 flex justify-between items-center bg-background/90 backdrop-blur-md border-b border-border transition-all">
        <div className="flex items-center gap-2">
          <img
            src={`${import.meta.env.BASE_URL}images/rcc-crm-logo.png`}
            alt="RCC CRM logo"
            width={36}
            height={36}
            className="w-9 h-9 object-contain"
          />
          <span className="font-bold text-xl tracking-tight text-foreground" style={{ fontFamily: "var(--font-display)" }}>RCC CRM</span>
        </div>
        
        <div className="hidden md:flex items-center gap-8 font-medium">
          <a href="#features" className="text-muted-foreground hover:text-foreground transition-colors">Features</a>
          <a href="#platform" className="text-muted-foreground hover:text-foreground transition-colors">Platform</a>
          <a href="#pricing" className="text-muted-foreground hover:text-foreground transition-colors">Pricing</a>
          <Link href="/login" className="bg-foreground text-background hover:bg-foreground/90 px-5 py-2.5 rounded-md font-semibold transition-colors shadow-sm" data-testid="link-login">
            Log in
          </Link>
        </div>

        <button 
          className="md:hidden text-foreground p-2"
          onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
          aria-label="Toggle menu"
        >
          {mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
        </button>
      </header>

      {/* Mobile Menu Dropdown */}
      {mobileMenuOpen && (
        <div className="md:hidden fixed top-[73px] left-0 w-full bg-background border-b border-border z-40 px-6 py-4 flex flex-col gap-4 shadow-elevated">
          <a href="#features" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>Features</a>
          <a href="#platform" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>Platform</a>
          <a href="#pricing" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>Pricing</a>
          <Link href="/login" className="bg-foreground text-background text-center py-3 rounded-md font-semibold" onClick={() => setMobileMenuOpen(false)}>
            Log in
          </Link>
        </div>
      )}

      <main className="flex-1">
        {/* HERO SECTION */}
        <section className="pt-32 pb-16 md:pt-48 md:pb-32 px-6 md:px-12 max-w-7xl mx-auto grid lg:grid-cols-2 gap-12 lg:gap-8 items-center">
          <div className="space-y-8 relative z-10">
            <FadeIn delay={0}>
              <span className="inline-block py-1.5 px-4 rounded-full bg-primary/10 text-primary font-semibold text-sm mb-4 border border-primary/20">
                Built by Contractors, for Contractors
              </span>
              <h1 className="text-5xl md:text-6xl lg:text-7xl font-bold leading-[1.1] tracking-tight text-foreground">
                The CRM Built for <span className="text-primary">Masonry</span> and <span className="text-primary">Concrete</span> Contractors
              </h1>
            </FadeIn>

            <FadeIn delay={0.1}>
              <p className="text-lg md:text-xl text-muted-foreground leading-relaxed max-w-xl">
                Turn a wall measurement into a signed quote, a scheduled job, and a paid invoice—without paperwork ever touching the truck. 
              </p>
            </FadeIn>

            <FadeIn delay={0.2}>
              <div className="flex flex-col sm:flex-row gap-4">
                <Link href="/login" className="bg-primary text-primary-foreground hover:bg-primary/90 px-8 py-4 rounded-md font-semibold text-lg flex items-center justify-center gap-2 transition-transform hover:-translate-y-0.5 shadow-md">
                  Get Started
                  <ArrowRight className="w-5 h-5" />
                </Link>
                <a href="#features" className="bg-secondary text-secondary-foreground hover:bg-secondary/80 px-8 py-4 rounded-md font-semibold text-lg flex items-center justify-center transition-colors border border-border">
                  See Features
                </a>
              </div>
            </FadeIn>
          </div>

          <FadeIn delay={0.3} direction="left" className="relative">
            <div className="aspect-[4/5] md:aspect-square lg:aspect-[4/5] relative">
              <HeroWorkflowDiagram />
            </div>
            
            {/* Floating card */}
            <motion.div 
              initial={import.meta.env.SSR ? false : { opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.6, delay: 0.8 }}
              className="absolute -bottom-6 -left-6 md:-left-12 bg-card p-5 md:p-6 rounded-xl shadow-elevated border border-border z-20 max-w-[240px] hidden sm:block"
            >
              <div className="flex items-center gap-3 mb-2">
                <div className="bg-green-100 text-green-700 p-2 rounded-full">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <p className="font-semibold text-card-foreground">Quote Approved</p>
              </div>
              <p className="text-sm text-muted-foreground">Client signed via SMS link. Ready to schedule.</p>
            </motion.div>
          </FadeIn>
        </section>

        {/* LOGO / TRUST BANNER */}
        <section className="bg-sidebar py-16 px-6 relative overflow-hidden border-y border-sidebar-border">
          <div className="absolute inset-0 opacity-[0.03] bg-[radial-gradient(circle_at_center,_var(--tw-gradient-stops))] from-white to-transparent pointer-events-none"></div>
          <div className="max-w-7xl mx-auto text-center relative z-10">
            <FadeIn>
              <h2 className="text-sidebar-foreground/60 tracking-[0.2em] uppercase text-sm font-semibold mb-8">
                Built for the trades you actually work
              </h2>
              <div className="flex flex-wrap justify-center items-center gap-8 md:gap-16 opacity-70 grayscale">
                <div className="flex items-center gap-2 text-sidebar-foreground font-bold text-xl md:text-2xl" style={{ fontFamily: "var(--font-display)" }}>
                  <HardHat className="w-6 h-6 md:w-8 md:h-8"/> MASONRY
                </div>
                <div className="flex items-center gap-2 text-sidebar-foreground font-bold text-xl md:text-2xl" style={{ fontFamily: "var(--font-display)" }}>
                  <ShieldCheck className="w-6 h-6 md:w-8 md:h-8"/> CONCRETE
                </div>
                <div className="flex items-center gap-2 text-sidebar-foreground font-bold text-xl md:text-2xl" style={{ fontFamily: "var(--font-display)" }}>
                  <Calculator className="w-6 h-6 md:w-8 md:h-8"/> TUCK-POINTING
                </div>
                <div className="flex items-center gap-2 text-sidebar-foreground font-bold text-xl md:text-2xl" style={{ fontFamily: "var(--font-display)" }}>
                  <HardHat className="w-6 h-6 md:w-8 md:h-8"/> VENEER
                </div>
              </div>
            </FadeIn>
          </div>
        </section>

        {/* FEATURES GRID */}
        <section id="features" className="py-24 px-6 md:px-12 max-w-7xl mx-auto">
          <div className="text-center max-w-3xl mx-auto mb-16">
            <FadeIn>
              <h2 className="text-3xl md:text-5xl font-bold mb-6 text-foreground">Everything you need to run the job.</h2>
              <p className="text-lg md:text-xl text-muted-foreground leading-relaxed">
                From the first measurement to the final paycheck, RCC CRM handles the heavy lifting so you can focus on the build.
              </p>
            </FadeIn>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6 md:gap-8">
            {features.map((feature, i) => (
              <FadeIn key={i} delay={i * 0.1}>
                <div className="bg-card h-full p-8 rounded-2xl shadow-sm border border-border hover:border-primary/50 transition-colors group">
                  <div className="bg-primary/10 w-14 h-14 rounded-xl flex items-center justify-center mb-6 text-primary group-hover:scale-110 transition-transform">
                    <feature.icon className="w-7 h-7" />
                  </div>
                  <h3 className="text-xl font-semibold mb-3 text-card-foreground">{feature.title}</h3>
                  <p className="text-muted-foreground leading-relaxed">
                    {feature.description}
                  </p>
                </div>
              </FadeIn>
            ))}
          </div>
        </section>

        {/* DEEP DIVE 1 */}
        <section id="platform" className="py-24 px-6 md:px-12 bg-secondary/30 border-y border-border">
          <div className="max-w-7xl mx-auto grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
            <FadeIn direction="right" className="relative order-2 lg:order-1">
              <div className="aspect-square md:aspect-[4/3] lg:aspect-square relative">
                <EstimateCalculatorDiagram />
              </div>
            </FadeIn>

            <div className="space-y-6 order-1 lg:order-2">
              <FadeIn>
                <h2 className="text-4xl md:text-5xl font-bold leading-tight text-foreground">Leave the paperwork at the office.</h2>
                <p className="text-xl text-muted-foreground leading-relaxed mt-6">
                  You don't get paid to shuffle paper. RCC CRM runs the entire job lifecycle from the tailgate of your truck. From the first call to the final paid invoice, every detail is stored in one organized job folder.
                </p>
                <ul className="space-y-4 pt-6">
                  {[
                    "Convert a wall measurement into a priced estimate in minutes",
                    "Track permit statuses and city approvals before scheduling",
                    "Capture electronic signatures on the spot",
                    "Never lose a job folder in the truck again"
                  ].map((item, i) => (
                    <li key={i} className="flex items-start gap-3">
                      <CheckCircle2 className="w-6 h-6 text-primary shrink-0 mt-0.5" />
                      <span className="text-foreground text-lg">{item}</span>
                    </li>
                  ))}
                </ul>
              </FadeIn>
            </div>
          </div>
        </section>

        {/* DEEP DIVE 2 */}
        <section className="py-24 px-6 md:px-12 bg-background">
          <div className="max-w-7xl mx-auto grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
            <div className="space-y-6">
              <FadeIn>
                <div className="inline-flex items-center gap-2 bg-primary/10 text-primary px-4 py-2 rounded-full font-semibold text-sm mb-4 border border-primary/20">
                  <Languages className="w-4 h-4" />
                  Bilingual Support
                </div>
                <h2 className="text-4xl md:text-5xl font-bold leading-tight text-foreground">A portal your crew will actually use.</h2>
                <p className="text-xl text-muted-foreground leading-relaxed mt-6">
                  The office isn't the only place work gets done. Empower your project managers, foremen, and workers with a dedicated field app that speaks their language.
                </p>
                <ul className="space-y-4 pt-6">
                  {[
                    "English and Spanish interfaces seamlessly toggleable",
                    "Upload jobsite progress photos straight to the CRM",
                    "Scan and attach material receipts from the field",
                    "View scheduled dates, addresses, and job specs instantly"
                  ].map((item, i) => (
                    <li key={i} className="flex items-start gap-3">
                      <CheckCircle2 className="w-6 h-6 text-primary shrink-0 mt-0.5" />
                      <span className="text-foreground text-lg">{item}</span>
                    </li>
                  ))}
                </ul>
              </FadeIn>
            </div>

            <FadeIn direction="left" className="relative">
              <div className="aspect-square md:aspect-[4/3] lg:aspect-square relative">
                <CrewPortalDiagram />
              </div>
            </FadeIn>
          </div>
        </section>

        {/* PRICING */}
        <section id="pricing" className="py-24 px-6 md:px-12 bg-secondary/30 border-y border-border">
          <div className="max-w-xl mx-auto text-center">
            <FadeIn>
              <h2 className="text-3xl md:text-5xl font-bold mb-4 text-foreground">One simple price</h2>
              <p className="text-lg text-muted-foreground mb-10">Everything included. No per-feature upsells. Cancel anytime.</p>
            </FadeIn>
            <FadeIn delay={0.1}>
              <div className="rounded-2xl border bg-card p-8 shadow-sm text-left">
                <div className="flex items-baseline gap-2 justify-center">
                  <span className="text-5xl font-bold text-foreground">$19</span>
                  <span className="text-muted-foreground">/ month</span>
                </div>
                <p className="text-center text-sm text-muted-foreground mt-2">14-day free trial. No card needed to start.</p>
                <ul className="mt-8 space-y-3 text-sm">
                  {[
                    "Leads, quotes with e-signature, jobs and invoices",
                    "Scheduling calendar and crew app (English & Spanish)",
                    "Customer portal to sign quotes and view invoices",
                    "Timesheets, payroll and P&L reports",
                    "Masonry & concrete estimating calculators",
                  ].map((item) => (
                    <li key={item} className="flex gap-3 items-start">
                      <CheckCircle2 className="w-5 h-5 text-primary shrink-0" />
                      <span className="text-foreground">{item}</span>
                    </li>
                  ))}
                </ul>
                <a
                  href={`${import.meta.env.BASE_URL}`}
                  onClick={startTrial}
                  className="mt-8 w-full inline-flex items-center justify-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 px-8 py-4 rounded-md font-semibold text-lg shadow-md"
                  data-testid="link-start-trial"
                >
                  Start free trial
                  <ArrowRight className="w-5 h-5" />
                </a>
              </div>
            </FadeIn>
          </div>
        </section>

        {/* FAQ SECTION — keep in sync with the FAQPage JSON-LD in index.html */}
        <section id="faq" className="py-24 px-6 md:px-12 max-w-4xl mx-auto">
          <div className="text-center mb-12">
            <FadeIn>
              <h2 className="text-3xl md:text-5xl font-bold mb-4 text-foreground">Frequently asked questions</h2>
              <p className="text-lg text-muted-foreground">Straight answers, no sales pitch.</p>
            </FadeIn>
          </div>
          <div className="space-y-4">
            {[
              {
                q: "What trades is RCC CRM built for?",
                a: "Masonry and concrete work: tuck-pointing, block and brick, poured concrete, and stone veneer. The built-in calculators estimate mortar bags and crew-days for each trade so quotes start from real numbers.",
              },
              {
                q: "Can clients sign quotes from their phone?",
                a: "Yes. Every quote can be sent as a secure link by text or email. The client signs right on their phone, and the signed job automatically moves into your ready-to-proceed pipeline.",
              },
              {
                q: "Does it handle deposits and invoicing?",
                a: "Yes. When a quote is signed, a deposit request goes out automatically, and a final invoice is generated the moment the job is marked complete — no retyping anything.",
              },
              {
                q: "Is there a Spanish version for my crew?",
                a: "Yes. The worker portal is fully bilingual — every worker can switch between English and Spanish, upload jobsite photos, and scan receipts from their phone.",
              },
              {
                q: "Does it replace my bookkeeping spreadsheets?",
                a: "For job finances, yes. Payroll runs, job expenses, overhead, and profit-and-loss reports are built in, so you always know what each job actually made.",
              },
            ].map((item) => (
              <FadeIn key={item.q}>
                <details className="group bg-card border border-border rounded-xl p-6 open:shadow-md transition-shadow" data-testid={`faq-${item.q.slice(0, 20)}`}>
                  <summary className="cursor-pointer font-semibold text-lg text-foreground list-none flex items-center justify-between gap-4">
                    {item.q}
                    <span className="text-primary transition-transform group-open:rotate-45 text-2xl leading-none shrink-0" aria-hidden="true">+</span>
                  </summary>
                  <p className="mt-4 text-muted-foreground leading-relaxed">{item.a}</p>
                </details>
              </FadeIn>
            ))}
          </div>
        </section>

        {/* CTA SECTION */}
        <section className="py-24 px-6 md:px-12 bg-sidebar text-sidebar-foreground relative overflow-hidden border-t border-sidebar-border">
          <div className="absolute inset-0 bg-primary/5 mix-blend-overlay pointer-events-none"></div>
          <div className="max-w-4xl mx-auto text-center relative z-10 space-y-8">
            <FadeIn>
              <h2 className="text-4xl md:text-5xl lg:text-6xl font-bold tracking-tight">
                Ready to run a tighter crew?
              </h2>
            </FadeIn>
            <FadeIn delay={0.1}>
              <p className="text-xl text-sidebar-foreground/80 max-w-2xl mx-auto leading-relaxed">
                Join the masonry and concrete contractors who traded their paperwork for profit.
              </p>
            </FadeIn>
            <FadeIn delay={0.2}>
              <Link href="/login" className="inline-flex items-center justify-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 px-10 py-5 rounded-md font-semibold text-lg transition-transform hover:-translate-y-0.5 shadow-lg mt-4">
                Log In to Dashboard
                <ArrowRight className="w-5 h-5" />
              </Link>
            </FadeIn>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="bg-background border-t border-border py-12 px-6 md:px-12">
        <div className="max-w-7xl mx-auto">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-10 mb-10">
            <div>
              <div className="flex items-center gap-2 mb-4">
                <img
                  src={`${import.meta.env.BASE_URL}images/rcc-crm-logo.png`}
                  alt="RCC CRM logo"
                  width={32}
                  height={32}
                  loading="lazy"
                  className="w-8 h-8 object-contain"
                />
                <span className="font-bold text-xl text-foreground" style={{ fontFamily: "var(--font-display)" }}>RCC CRM</span>
              </div>
              <p className="text-muted-foreground text-sm leading-relaxed">
                CRM software for masonry and concrete contractors — quotes, scheduling, invoicing, and payroll in one place.
              </p>
            </div>
            <nav aria-label="Product">
              <h3 className="font-semibold text-foreground mb-3">Product</h3>
              <ul className="space-y-2 text-sm text-muted-foreground">
                <li><a href="#features" className="hover:text-foreground transition-colors">CRM features for contractors</a></li>
                <li><a href="#platform" className="hover:text-foreground transition-colors">Job platform overview</a></li>
                <li><a href="#faq" className="hover:text-foreground transition-colors">Frequently asked questions</a></li>
              </ul>
            </nav>
            <nav aria-label="Trades served">
              <h3 className="font-semibold text-foreground mb-3">Built for</h3>
              <ul className="space-y-2 text-sm text-muted-foreground">
                <li>Masonry contractors</li>
                <li>Concrete contractors</li>
                <li>Tuck-pointing crews</li>
                <li>Block, brick &amp; stone veneer</li>
              </ul>
            </nav>
            <nav aria-label="Account">
              <h3 className="font-semibold text-foreground mb-3">Account</h3>
              <ul className="space-y-2 text-sm text-muted-foreground">
                <li><Link href="/login" className="hover:text-foreground transition-colors">Log in to your dashboard</Link></li>
              </ul>
            </nav>
          </div>
          <div className="border-t border-border pt-6 text-center md:text-left">
            <p className="text-muted-foreground text-sm">
              &copy; {new Date().getFullYear()} RCC CRM. Built for the trades. All rights reserved.
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
