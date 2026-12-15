import { Router, type IRouter } from "express";
import { db, materialsTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { CreateMaterialBody, UpdateMaterialBody } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";

const router: IRouter = Router();

router.get("/materials", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const materials = await db.select().from(materialsTable).where(eq(materialsTable.companyId, companyId)).orderBy(materialsTable.category, materialsTable.name);
    res.json(materials.map(formatMaterial));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch materials" });
  }
});

router.post("/materials", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const body = validateBody(req, res, CreateMaterialBody);
    if (!body) return;
    // unitCost / quantity arrive as numbers per the schema but the DB
    // columns are decimal (stringified) — coerce here to keep the existing
    // storage format intact.
    const vals: Record<string, unknown> = {
      ...body,
      unitCost: String(body.unitCost),
      quantity: String(body.quantity),
      companyId,
    };
    const [material] = await db
      .insert(materialsTable)
      .values(vals as typeof materialsTable.$inferInsert)
      .returning();
    res.status(201).json(formatMaterial(material));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create material" });
  }
});

router.put("/materials/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(paramString(req.params.id, "id"));
    const body = validateBody(req, res, UpdateMaterialBody);
    if (!body) return;
    const vals: Record<string, unknown> = {
      ...body,
      unitCost: String(body.unitCost),
      quantity: String(body.quantity),
      updatedAt: new Date(),
    };
    const [material] = await db.update(materialsTable).set(vals).where(and(eq(materialsTable.id, id), eq(materialsTable.companyId, companyId))).returning();
    if (!material) return void res.status(404).json({ error: "Material not found" });
    res.json(formatMaterial(material));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update material" });
  }
});

router.delete("/materials/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(paramString(req.params.id, "id"));
    await db.delete(materialsTable).where(and(eq(materialsTable.id, id), eq(materialsTable.companyId, companyId)));
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete material" });
  }
});

function formatMaterial(m: any) {
  return {
    ...m,
    unitCost: Number(m.unitCost),
    quantity: Number(m.quantity),
    createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : m.createdAt,
    updatedAt: m.updatedAt instanceof Date ? m.updatedAt.toISOString() : m.updatedAt,
  };
}

export default router;
