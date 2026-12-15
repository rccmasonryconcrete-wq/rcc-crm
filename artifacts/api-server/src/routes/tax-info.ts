import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, jobExpensesTable, jobsTable, clientsTable, workersTable, leadsTable } from "@workspace/db";
import { eq, desc, sql, and } from "drizzle-orm";

// Tax Information is admin-only. Worker tokens (including PM/foreman)
// are rejected even if they know the URL. Mirrors the isAdmin pattern
// used in audit-log.ts / workers.ts / accounting.ts.
function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !String(id).startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

const router: IRouter = Router();

// Scoped to this router's own paths: a bare router.use(requireAdmin) runs for
// EVERY request that reaches this router (all routers mount at /api), which
// locked foremen/PMs out of every route mounted after it.
router.use("/accounting/tax-info", requireAdmin);

// ─── IRS Deduction Rules for Masonry/Concrete Contractors ───────────────────
interface DeductionRule {
  percent: number;
  irsCode: string;
  label: string;
  tip: string;
  notes?: string;
}

const CATEGORY_RULES: Record<string, DeductionRule> = {
  materials: {
    percent: 100,
    irsCode: "Schedule C, Line 38",
    label: "Cost of Goods Sold",
    tip: "All materials directly used in jobs (concrete, masonry blocks, mortar, rebar, etc.) are fully deductible as Cost of Goods Sold.",
    notes: "Keep purchase receipts. Materials inventory on hand at year-end must be counted and excluded.",
  },
  labor: {
    percent: 100,
    irsCode: "Schedule C, Line 26 / Line 11",
    label: "Wages & Contract Labor",
    tip: "Worker wages (W-2) are deductible on Line 26. Subcontractor payments (1099-NEC) go on Line 11. File 1099-NEC for any contractor paid $600+ in the year.",
    notes: "Maintain records of hours worked, pay rates, and W-9s from all contractors.",
  },
  equipment: {
    percent: 100,
    irsCode: "Schedule C, Line 13 / Section 179",
    label: "Section 179 Deduction",
    tip: "Equipment costing under $2,500 per item can be fully deducted in the year purchased (de minimis safe harbor). Larger equipment qualifies for 100% bonus depreciation under Section 179 (up to $1.16M limit for 2023).",
    notes: "Keep purchase invoices. Heavy equipment may need to be depreciated via MACRS over 5 or 7 years if Section 179 limit is exceeded.",
  },
  tools: {
    percent: 100,
    irsCode: "Schedule C, Line 13 / De Minimis",
    label: "Tools & Small Equipment",
    tip: "Hand tools and small equipment under $2,500 per item are 100% deductible in the year of purchase under the IRS de minimis safe harbor rule.",
    notes: "Items over $2,500 must be capitalized and depreciated unless Section 179 is elected.",
  },
  vehicle: {
    percent: 100,
    irsCode: "Schedule C, Line 9",
    label: "Vehicle / Car & Truck Expenses",
    tip: "You can deduct actual vehicle expenses (gas, insurance, repairs, depreciation) OR the standard mileage rate (67¢/mile in 2024). A mileage log with date, destination, and purpose is required.",
    notes: "If the vehicle is also used personally, only the business-use percentage is deductible. Standard mileage may not be used for vehicles previously depreciated under MACRS.",
  },
  fuel: {
    percent: 100,
    irsCode: "Schedule C, Line 9",
    label: "Vehicle / Fuel Expenses",
    tip: "Fuel costs are deductible as part of actual vehicle expenses (Schedule C, Line 9). Alternatively, use the standard mileage rate (67¢/mile, 2024) instead — but not both.",
    notes: "Keep fuel receipts and a mileage log. Only business trips qualify.",
  },
  overhead: {
    percent: 100,
    irsCode: "Schedule C, Lines 15–27",
    label: "Business Overhead",
    tip: "General overhead including rent, utilities, insurance, office supplies, and business phone are fully deductible. If you work from home, a portion of home expenses may qualify under the home office deduction.",
    notes: "Home office must be used regularly and exclusively for business. Simplified method = $5/sq ft (max 300 sq ft).",
  },
  insurance: {
    percent: 100,
    irsCode: "Schedule C, Line 15",
    label: "Business Insurance",
    tip: "General liability, workers' compensation, and other business insurance premiums are 100% deductible.",
    notes: "Health insurance premiums for self-employed owners are deductible on Schedule 1, Form 1040 (not Schedule C).",
  },
  meals: {
    percent: 50,
    irsCode: "Schedule C, Line 24b",
    label: "Meals (50% Deductible)",
    tip: "Business meals are only 50% deductible under IRS rules. The meal must have a clear business purpose — keep notes on who attended and what was discussed.",
    notes: "Entertainment expenses (concerts, events) are generally NOT deductible since the Tax Cuts and Jobs Act (2018). Only meals qualify at 50%.",
  },
  advertising: {
    percent: 100,
    irsCode: "Schedule C, Line 8",
    label: "Advertising & Marketing",
    tip: "All advertising costs — including digital ads, signage, business cards, vehicle wraps, and website costs — are 100% deductible.",
  },
  marketing: {
    percent: 100,
    irsCode: "Schedule C, Line 8",
    label: "Advertising & Marketing",
    tip: "Marketing expenses including social media ads, flyers, website hosting, and promotional materials are fully deductible as advertising costs.",
  },
  software: {
    percent: 100,
    irsCode: "Schedule C, Line 18 / Line 22",
    label: "Software & Subscriptions",
    tip: "Business software subscriptions (CRM, accounting, design tools) are 100% deductible. Annual subscriptions are deducted in the year paid.",
  },
  training: {
    percent: 100,
    irsCode: "Schedule C, Line 27a",
    label: "Education & Training",
    tip: "Training and education costs that maintain or improve skills required in your current business are fully deductible. This includes certifications, safety courses, and trade publications.",
    notes: "Education costs for entering a new profession are NOT deductible.",
  },
  permits: {
    percent: 100,
    irsCode: "Schedule C, Line 23",
    label: "Licenses & Permits",
    tip: "Business licenses, contractor permits, and professional certifications are fully deductible as ordinary business expenses.",
  },
  tax: {
    percent: 100,
    irsCode: "Schedule C, Line 23",
    label: "Taxes & Licenses",
    tip: "Business-related taxes (payroll taxes, sales tax on supplies, state business taxes) are deductible. Professional fees paid to accountants or tax preparers for business returns are also fully deductible.",
    notes: "Federal income tax and self-employment tax are NOT deductible here. Half of self-employment tax is deductible on Schedule 1.",
  },
  professional: {
    percent: 100,
    irsCode: "Schedule C, Line 17",
    label: "Professional Services",
    tip: "Attorney, accountant, and consulting fees paid for business purposes are 100% deductible.",
  },
  repairs: {
    percent: 100,
    irsCode: "Schedule C, Line 21",
    label: "Repairs & Maintenance",
    tip: "Routine repairs and maintenance on business equipment and property are fully deductible in the year incurred. Improvements that extend useful life must be capitalized.",
    notes: "A repair restores original function. An improvement adds new value — improvements must be depreciated.",
  },
  utilities: {
    percent: 100,
    irsCode: "Schedule C, Line 25",
    label: "Utilities",
    tip: "Business utilities (electric, gas, water, internet) for your office or job site are fully deductible.",
  },
  subcontractor: {
    percent: 100,
    irsCode: "Schedule C, Line 11",
    label: "Contract Labor",
    tip: "Payments to subcontractors are 100% deductible. Issue a 1099-NEC to anyone paid $600 or more in the calendar year. Keep signed W-9 forms on file.",
    notes: "Failure to file required 1099s can result in IRS penalties and disallowed deductions.",
  },
  profit: {
    percent: 0,
    irsCode: "N/A",
    label: "Owner Draw / Profit Allocation",
    tip: "Owner draws and profit allocations are NOT tax-deductible business expenses. As a self-employed contractor, you pay taxes on net profit — owner draws come from that profit.",
    notes: "If structured as an S-Corp, paying yourself a reasonable salary is deductible as wages.",
  },
};

function getDeductionRule(category: string, description: string, notes: string): DeductionRule {
  const cat = (category ?? "").toLowerCase().trim();
  const desc = (description ?? "").toLowerCase();
  const n = (notes ?? "").toLowerCase();
  const combined = `${desc} ${n}`;

  // Try exact category match first
  if (CATEGORY_RULES[cat]) return CATEGORY_RULES[cat];

  // Keyword inference from description
  if (combined.match(/\b(concrete|cement|mortar|block|brick|rebar|sand|gravel|stone|aggregate|masonry|caulk|sealant|joint|mix)\b/))
    return CATEGORY_RULES["materials"];
  if (combined.match(/\b(fuel|gas|diesel|petrol)\b/))
    return CATEGORY_RULES["fuel"];
  if (combined.match(/\b(truck|van|vehicle|car|auto|mileage)\b/))
    return CATEGORY_RULES["vehicle"];
  if (combined.match(/\b(tool|saw|drill|grinder|level|trowel|hammer|chisel|mixer)\b/))
    return CATEGORY_RULES["tools"];
  if (combined.match(/\b(software|app|subscription|saas|license)\b/))
    return CATEGORY_RULES["software"];
  if (combined.match(/\b(insurance|liability|workers.?comp|bond)\b/))
    return CATEGORY_RULES["insurance"];
  if (combined.match(/\b(meal|lunch|dinner|breakfast|food|restaurant|coffee)\b/))
    return CATEGORY_RULES["meals"];
  if (combined.match(/\b(ad|advertis|marketing|flyer|sign|website|social media|promotion)\b/))
    return CATEGORY_RULES["advertising"];
  if (combined.match(/\b(permit|license|cert|certif)\b/))
    return CATEGORY_RULES["permits"];
  if (combined.match(/\b(repair|fix|maintain|maintenance)\b/))
    return CATEGORY_RULES["repairs"];
  if (combined.match(/\b(subcontract|sub-contract|1099|contractor)\b/))
    return CATEGORY_RULES["subcontractor"];
  if (combined.match(/\b(utility|electric|water|internet|phone)\b/))
    return CATEGORY_RULES["utilities"];
  if (combined.match(/\b(training|course|class|certif|education|seminar)\b/))
    return CATEGORY_RULES["training"];

  // Default: overhead at 100%
  return {
    percent: 100,
    irsCode: "Schedule C, Line 27a",
    label: "Other Business Expense",
    tip: "This expense appears to be a legitimate ordinary and necessary business expense, likely deductible at 100%. Consult your tax professional to confirm classification.",
  };
}

router.get("/accounting/tax-info", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const year = (req.query.year as string) ?? String(new Date().getFullYear());

    const expenses = await db
      .select({
        id: jobExpensesTable.id,
        jobId: jobExpensesTable.jobId,
        jobTitle: jobsTable.title,
        clientName: sql<string>`concat(${clientsTable.firstName}, ' ', ${clientsTable.lastName})`,
        // Scalar subquery: most-recent lead's RCC# for the expense's client.
        // Avoids row duplication that would inflate category totals.
        leadRccNumber: sql<string | null>`(
          SELECT ${leadsTable.rccNumber}
          FROM ${leadsTable}
          WHERE ${leadsTable.convertedToClientId} = ${clientsTable.id}
            AND ${leadsTable.companyId} = ${companyId}
          ORDER BY ${leadsTable.createdAt} DESC
          LIMIT 1
        )`,
        workerId: jobExpensesTable.workerId,
        workerName: workersTable.name,
        category: jobExpensesTable.category,
        description: jobExpensesTable.description,
        amount: jobExpensesTable.amount,
        date: jobExpensesTable.date,
        notes: jobExpensesTable.notes,
        receiptObjectPath: jobExpensesTable.receiptObjectPath,
      })
      .from(jobExpensesTable)
      .leftJoin(jobsTable, eq(jobExpensesTable.jobId, jobsTable.id))
      .leftJoin(clientsTable, eq(jobsTable.clientId, clientsTable.id))
      .leftJoin(workersTable, eq(jobExpensesTable.workerId, workersTable.id))
      .where(and(eq(jobExpensesTable.companyId, companyId), sql`${jobExpensesTable.date} LIKE ${year + "-%"}`))
      .orderBy(desc(jobExpensesTable.date));

    // Enrich each transaction with deduction info
    const enriched = expenses.map(exp => {
      const rule = getDeductionRule(exp.category, exp.description, exp.notes ?? "");
      const amount = Number(exp.amount);
      const deductibleAmount = (amount * rule.percent) / 100;
      return {
        ...exp,
        amount,
        deductiblePercent: rule.percent,
        deductibleAmount,
        nonDeductibleAmount: amount - deductibleAmount,
        irsCode: rule.irsCode,
        deductionLabel: rule.label,
        deductionTip: rule.tip,
        deductionNotes: rule.notes ?? null,
      };
    });

    // Summary by category
    const catMap: Record<string, {
      category: string;
      label: string;
      irsCode: string;
      totalAmount: number;
      deductibleAmount: number;
      percent: number;
      tip: string;
      notes: string | null;
      count: number;
    }> = {};

    for (const e of enriched) {
      const key = e.category;
      if (!catMap[key]) {
        catMap[key] = {
          category: key,
          label: e.deductionLabel,
          irsCode: e.irsCode,
          totalAmount: 0,
          deductibleAmount: 0,
          percent: e.deductiblePercent,
          tip: e.deductionTip,
          notes: e.deductionNotes,
          count: 0,
        };
      }
      catMap[key].totalAmount += e.amount;
      catMap[key].deductibleAmount += e.deductibleAmount;
      catMap[key].count += 1;
    }

    const categories = Object.values(catMap).sort((a, b) => b.deductibleAmount - a.deductibleAmount);

    const totalExpenses = enriched.reduce((s, e) => s + e.amount, 0);
    const totalDeductible = enriched.reduce((s, e) => s + e.deductibleAmount, 0);
    const totalNonDeductible = totalExpenses - totalDeductible;

    // Estimate tax savings at common bracket rates
    const taxSavings = {
      at22pct: +(totalDeductible * 0.22).toFixed(2),
      at24pct: +(totalDeductible * 0.24).toFixed(2),
      at32pct: +(totalDeductible * 0.32).toFixed(2),
      selfEmploymentTax: +(totalDeductible * 0.1413).toFixed(2), // SE tax rate
    };

    res.json({
      year,
      summary: {
        totalExpenses: +totalExpenses.toFixed(2),
        totalDeductible: +totalDeductible.toFixed(2),
        totalNonDeductible: +totalNonDeductible.toFixed(2),
        deductiblePercent: totalExpenses > 0 ? +((totalDeductible / totalExpenses) * 100).toFixed(1) : 0,
        taxSavings,
        transactionCount: enriched.length,
      },
      categories,
      transactions: enriched,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch tax information" });
  }
});

export default router;
