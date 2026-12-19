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
  X,
  Users,
  Smartphone,
  ClipboardList,
  Globe,
  Receipt,
  XCircle
} from "lucide-react";
import { useState } from "react";
import { HeroWorkflowDiagram } from "../components/landing/HeroWorkflowDiagram";
import { EstimateCalculatorDiagram } from "../components/landing/EstimateCalculatorDiagram";
import { CrewPortalDiagram } from "../components/landing/CrewPortalDiagram";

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
      title: "Trade Calculators & AI Estimates",
      description: "Built-in estimators for tuck-pointing, block, brick, concrete, and veneer. Mortar bags, materials, and crew-days are figured for you, so every quote starts from real numbers."
    },
    {
      icon: FileSignature,
      title: "E-Signature Quotes",
      description: "Send professional quotes by text or email. Clients sign right on their phone, and the job moves into your pipeline automatically."
    },
    {
      icon: CheckSquare,
      title: "Ready-to-Proceed Pipeline",
      description: "Checklists and urgency timers make sure no signed job goes stale. See at a glance what's holding up a start date."
    },
    {
      icon: CalendarDays,
      title: "Crew Scheduling",
      description: "A job calendar built for the trades. Assign crews, push dates for weather, and keep everyone on the same page."
    },
    {
      icon: Wallet,
      title: "Deposits & Invoices",
      description: "Deposit requests go out when a job is signed, and the final invoice is ready the moment the job is marked complete."
    },
    {
      icon: LineChart,
      title: "Payroll, Bookkeeping & P&L",
      description: "Know exactly what every job made. Payroll, job expenses, overhead, and profit-and-loss reports are built in."
    },
    {
      icon: Smartphone,
      title: "Crew App in English & Spanish",
      description: "Workers see their assigned jobs, upload before and after photos, and report what got done from their phone, in the language they're most comfortable with."
    },
    {
      icon: Globe,
      title: "Customer Portal & Online Lead Form",
      description: "Put a request form on your website so new leads land straight in the CRM, and give every customer a portal to see their quote, sign, and pay."
    },
    {
      icon: Users,
      title: "Whole Team, One Price",
      description: "Office staff, project managers, foremen, and crew all get their own login. No per-user fees, ever."
    }
  ];

  const steps = [
    {
      icon: ClipboardList,
      title: "Capture the lead",
      description: "Calls, website requests, and referrals all land in one list, so nobody falls through the cracks."
    },
    {
      icon: Calculator,
      title: "Measure & quote on site",
      description: "Punch in the measurements, let the calculator price it, and send a branded quote before you leave the driveway."
    },
    {
      icon: CalendarDays,
      title: "Get it signed & scheduled",
      description: "The customer signs on their phone, the deposit request goes out, and the job drops onto your crew calendar."
    },
    {
      icon: Receipt,
      title: "Finish, invoice & get paid",
      description: "Crews send photos and job updates from the field, so you know what got done and what is still needed."
    }
  ];

  const painPoints = [
    "Quotes written on a notepad or in a spreadsheet",
    "Signed jobs sitting for weeks because nobody followed up",
    "Timesheets texted in as photos at the end of the week",
    "No idea which jobs actually made money until tax time",
    "Paying for software per user, plus extra for a crew app"
  ];

  const included = [
    "Unlimited users: office, PMs, foremen & crew",
    "Unlimited leads, quotes, jobs & invoices",
    "Masonry & concrete trade calculators",
    "E-signatures by text or email",
    "Crew scheduling calendar",
    "Bilingual English/Spanish crew app",
    "Timesheets & payroll",
    "Bookkeeping & job P&L reports",
    "Customer portal & website lead form",
    "Your logo on every quote and invoice"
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
          <a href="#how-it-works" className="text-muted-foreground hover:text-foreground transition-colors">How it works</a>
          <a href="#pricing" className="text-muted-foreground hover:text-foreground transition-colors">Pricing</a>
          <a href="#faq" className="text-muted-foreground hover:text-foreground transition-colors">FAQ</a>
          <Link href="/login" className="text-foreground hover:text-primary font-semibold transition-colors" data-testid="link-login">
            Log in
          </Link>
          <Link href="/signup" className="bg-primary text-primary-foreground hover:bg-primary/90 px-5 py-2.5 rounded-md font-semibold transition-colors shadow-sm" data-testid="link-signup">
            Start free trial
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
          <a href="#how-it-works" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>How it works</a>
          <a href="#pricing" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>Pricing</a>
          <a href="#faq" className="text-foreground font-medium py-2" onClick={() => setMobileMenuOpen(false)}>FAQ</a>
          <Link href="/signup" className="bg-primary text-primary-foreground text-center py-3 rounded-md font-semibold" onClick={() => setMobileMenuOpen(false)}>
            Start free trial
          </Link>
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
                <Link href="/signup" className="bg-primary text-primary-foreground hover:bg-primary/90 px-8 py-4 rounded-md font-semibold text-lg flex items-center justify-center gap-2 transition-transform hover:-translate-y-0.5 shadow-md">
                  Start 14-day free trial
                  <ArrowRight className="w-5 h-5" />
                </Link>
                <a href="#pricing" className="bg-secondary text-secondary-foreground hover:bg-secondary/80 px-8 py-4 rounded-md font-semibold text-lg flex items-center justify-center transition-colors border border-border">
                  See pricing
                </a>
              </div>
              <ul className="flex flex-wrap gap-x-6 gap-y-2 pt-2 text-sm text-muted-foreground">
                {["$19/month, whole team", "No per-user fees", "English & Spanish", "Cancel anytime"].map((item) => (
                  <li key={item} className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-primary" />
                    {item}
                  </li>
                ))}
              </ul>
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

        {/* PROBLEM / SOUND FAMILIAR */}
        <section className="py-24 px-6 md:px-12 max-w-6xl mx-auto grid lg:grid-cols-2 gap-12 items-center">
          <FadeIn>
            <h2 className="text-3xl md:text-5xl font-bold mb-6 text-foreground">Sound familiar?</h2>
            <p className="text-lg md:text-xl text-muted-foreground leading-relaxed">
              Most masonry and concrete outfits run on notepads, group texts, and a spreadsheet somebody built years ago. It works, until a signed job slips, a timesheet goes missing, or you find out a job lost money after it's done.
            </p>
            <p className="text-lg md:text-xl text-foreground font-semibold leading-relaxed mt-6">
              RCC CRM was built by a working masonry and concrete contractor to fix exactly that.
            </p>
          </FadeIn>
          <FadeIn delay={0.1}>
            <ul className="space-y-4 bg-card border border-border rounded-2xl p-8 shadow-sm">
              {painPoints.map((item) => (
                <li key={item} className="flex items-start gap-3">
                  <XCircle className="w-6 h-6 text-red-500 shrink-0 mt-0.5" />
                  <span className="text-foreground text-lg">{item}</span>
                </li>
              ))}
            </ul>
          </FadeIn>
        </section>

        {/* HOW IT WORKS */}
        <section id="how-it-works" className="py-24 px-6 md:px-12 bg-secondary/30 border-y border-border">
          <div className="max-w-7xl mx-auto">
            <div className="text-center max-w-3xl mx-auto mb-16">
              <FadeIn>
                <h2 className="text-3xl md:text-5xl font-bold mb-6 text-foreground">From first call to final payment</h2>
                <p className="text-lg md:text-xl text-muted-foreground leading-relaxed">
                  Every job follows the same four steps, and RCC CRM handles the paperwork at each one.
                </p>
              </FadeIn>
            </div>
            <ol className="grid sm:grid-cols-2 lg:grid-cols-4 gap-6 md:gap-8">
              {steps.map((step, i) => (
                <FadeIn key={step.title} delay={i * 0.1}>
                  <li className="bg-card h-full p-8 rounded-2xl shadow-sm border border-border list-none">
                    <div className="flex items-center gap-3 mb-5">
                      <span className="bg-primary text-primary-foreground w-9 h-9 rounded-full flex items-center justify-center font-bold">{i + 1}</span>
                      <step.icon className="w-6 h-6 text-primary" />
                    </div>
                    <h3 className="text-xl font-semibold mb-3 text-card-foreground">{step.title}</h3>
                    <p className="text-muted-foreground leading-relaxed">{step.description}</p>
                  </li>
                </FadeIn>
              ))}
            </ol>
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
                    "Before and after photos on every crew visit",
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
          <div className="max-w-5xl mx-auto">
            <div className="text-center max-w-3xl mx-auto mb-12">
              <FadeIn>
                <h2 className="text-3xl md:text-5xl font-bold mb-6 text-foreground">One simple price</h2>
                <p className="text-lg md:text-xl text-muted-foreground leading-relaxed">
                  Everything included, for your whole company. No per-user fees, no add-ons, no contracts.
                </p>
              </FadeIn>
            </div>
            <div className="grid lg:grid-cols-5 gap-8 items-stretch">
              <FadeIn className="lg:col-span-2">
                <div className="bg-card h-full rounded-2xl border-2 border-primary shadow-elevated p-8 flex flex-col">
                  <span className="self-start py-1 px-3 rounded-full bg-primary/10 text-primary font-semibold text-sm border border-primary/20">
                    14 days free
                  </span>
                  <p className="mt-6 flex items-end gap-1">
                    <span className="text-6xl font-bold text-foreground">$19</span>
                    <span className="text-lg text-muted-foreground mb-2">/month</span>
                  </p>
                  <p className="text-muted-foreground mt-2">per company, not per user</p>
                  <Link href="/signup" className="mt-8 bg-primary text-primary-foreground hover:bg-primary/90 px-6 py-4 rounded-md font-semibold text-lg flex items-center justify-center gap-2 transition-transform hover:-translate-y-0.5 shadow-md" data-testid="link-pricing-signup">
                    Start free trial
                    <ArrowRight className="w-5 h-5" />
                  </Link>
                  <p className="text-sm text-muted-foreground mt-4 leading-relaxed">
                    A card is needed to start your trial. You won't be charged until day 15, and you can cancel anytime before then from the Billing page.
                  </p>
                </div>
              </FadeIn>
              <FadeIn delay={0.1} className="lg:col-span-3">
                <div className="bg-card h-full rounded-2xl border border-border shadow-sm p-8">
                  <h3 className="font-semibold text-xl text-foreground mb-6">Everything's included</h3>
                  <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-3">
                    {included.map((item) => (
                      <li key={item} className="flex items-start gap-2">
                        <CheckCircle2 className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                        <span className="text-foreground">{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </FadeIn>
            </div>

            {/* Comparison */}
            <FadeIn>
              <div className="mt-16 bg-card rounded-2xl border border-border shadow-sm overflow-x-auto">
                <table className="w-full text-left min-w-[560px]">
                  <caption className="sr-only">RCC CRM compared with typical field-service software</caption>
                  <thead>
                    <tr className="border-b border-border">
                      <th scope="col" className="p-5 font-semibold text-muted-foreground"></th>
                      <th scope="col" className="p-5 font-bold text-primary">RCC CRM</th>
                      <th scope="col" className="p-5 font-semibold text-muted-foreground">Typical field-service software</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ["Price", "$19/month for the whole company", "Often priced per user, with higher tiers for key features"],
                      ["Built for", "Masonry & concrete contractors", "Every trade, so nothing is specific to yours"],
                      ["Trade calculators", "Mortar, block, brick, concrete, veneer", "Usually not included"],
                      ["Crew app in Spanish", "Included", "Varies, sometimes limited"],
                      ["Payroll & job P&L", "Included", "Often a separate app or add-on"],
                    ].map(([label, ours, theirs]) => (
                      <tr key={label} className="border-b border-border last:border-0">
                        <th scope="row" className="p-5 font-semibold text-foreground">{label}</th>
                        <td className="p-5 text-foreground"><span className="flex items-start gap-2"><CheckCircle2 className="w-5 h-5 text-primary shrink-0 mt-0.5" />{ours}</span></td>
                        <td className="p-5 text-muted-foreground">{theirs}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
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
                a: "Yes. The worker portal is fully bilingual — every worker can switch between English and Spanish, upload jobsite photos, and report their work from their phone.",
              },
              {
                q: "Does it replace my bookkeeping spreadsheets?",
                a: "For job finances, yes. Payroll runs, job expenses, overhead, and profit-and-loss reports are built in, so you always know what each job actually made.",
              },
              {
                q: "How much does it cost?",
                a: "$19 a month for your whole company, with the first 14 days free. There are no per-user fees, so your office, project managers, foremen, and crew can all have their own login.",
              },
              {
                q: "Why do you need a card for the free trial?",
                a: "So your account keeps working without interruption when the trial ends. You won't be charged anything during the 14 days, and if you cancel before the trial ends you're never charged.",
              },
              {
                q: "Can I cancel anytime?",
                a: "Yes. There's no contract. Cancel from the Billing page in the CRM and you keep access until the end of the month you've already paid for.",
              },
              {
                q: "What happens if a payment fails?",
                a: "Your account keeps working while we retry the card over the next few days, and you can update your card from the Billing page. If the payment still can't go through, the account is paused until it's updated.",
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
                Try every feature free for 14 days. Set up your company in a few minutes, add your crew, and send your first quote today.
              </p>
            </FadeIn>
            <FadeIn delay={0.2}>
              <div className="flex flex-col sm:flex-row gap-4 justify-center mt-4">
                <Link href="/signup" className="inline-flex items-center justify-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 px-10 py-5 rounded-md font-semibold text-lg transition-transform hover:-translate-y-0.5 shadow-lg">
                  Start your free trial
                  <ArrowRight className="w-5 h-5" />
                </Link>
                <Link href="/login" className="inline-flex items-center justify-center gap-2 border border-sidebar-foreground/30 text-sidebar-foreground hover:bg-sidebar-foreground/10 px-10 py-5 rounded-md font-semibold text-lg transition-colors">
                  Log in
                </Link>
              </div>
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
                <li><a href="#how-it-works" className="hover:text-foreground transition-colors">How it works</a></li>
                <li><a href="#pricing" className="hover:text-foreground transition-colors">Pricing</a></li>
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
                <li><Link href="/signup" className="hover:text-foreground transition-colors">Start a free trial</Link></li>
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
