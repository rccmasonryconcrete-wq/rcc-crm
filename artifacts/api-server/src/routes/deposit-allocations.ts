import { Router, type IRouter } from "express";
import { db, depositAllocationsTable, invoicesTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";

const router: IRouter = Router();

router.get("/invoices/:invoiceId/deposit-allocations", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const invoiceId = parseInt(req.params.invoiceId, 10);
    const [allocation] = await db
      .select()
      .from(depositAllocationsTable)
      .where(and(eq(depositAllocationsTable.invoiceId, invoiceId), eq(depositAllocationsTable.companyId, companyId)));
    res.json(allocation ?? null);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch deposit allocations" });
  }
});

router.put("/invoices/:invoiceId/deposit-allocations", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const invoiceId = parseInt(req.params.invoiceId, 10);
    const { profitPct, overheadPct, materialsPct, laborPct, taxPct } = req.body as {
      profitPct?: number;
      overheadPct?: number;
      materialsPct?: number;
      laborPct?: number;
      taxPct?: number;
    };

    const [invoice] = await db
      .select({ id: invoicesTable.id })
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.companyId, companyId)));
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    const values = {
      invoiceId,
      companyId,
      profitPct: String(profitPct ?? 0),
      overheadPct: String(overheadPct ?? 0),
      materialsPct: String(materialsPct ?? 0),
      laborPct: String(laborPct ?? 0),
      taxPct: String(taxPct ?? 0),
      updatedAt: new Date(),
    };

    const [allocation] = await db
      .insert(depositAllocationsTable)
      .values(values)
      .onConflictDoUpdate({
        target: depositAllocationsTable.invoiceId,
        set: {
          profitPct: values.profitPct,
          overheadPct: values.overheadPct,
          materialsPct: values.materialsPct,
          laborPct: values.laborPct,
          taxPct: values.taxPct,
          updatedAt: values.updatedAt,
        },
      })
      .returning();
    res.json(allocation);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to save deposit allocations" });
  }
});

export default router;
