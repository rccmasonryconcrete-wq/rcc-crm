import { Router, type IRouter } from "express";
import { db, notificationsTable } from "@workspace/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

// Admin notification feed shows only company-wide rows (worker_id IS NULL).
// Worker-targeted rows (e.g. "you were assigned to RCC #123") are surfaced
// through the worker portal instead so they don't pollute the office's bell.

const router: IRouter = Router();

router.get("/notifications", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const rows = await db
      .select()
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.companyId, companyId),
        isNull(notificationsTable.workerId),
      ))
      .orderBy(desc(notificationsTable.createdAt));

    res.json(rows);
  } catch (err) {
    console.error("List notifications error:", err);
    res.status(500).json({ error: "Failed to load notifications" });
  }
});

router.post("/notifications/read-all", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const updated = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationsTable.companyId, companyId),
          isNull(notificationsTable.workerId),
          isNull(notificationsTable.readAt),
        ),
      )
      .returning({ id: notificationsTable.id });

    res.json({ success: true, updated: updated.length });
  } catch (err) {
    console.error("Mark all notifications read error:", err);
    res.status(500).json({ error: "Failed to mark notifications read" });
  }
});

router.post("/notifications/:id/read", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return void res.status(400).json({ error: "Invalid notification id" });
    }

    const updated = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationsTable.id, id),
          eq(notificationsTable.companyId, companyId),
          isNull(notificationsTable.workerId),
        ),
      )
      .returning({ id: notificationsTable.id, readAt: notificationsTable.readAt });

    if (updated.length === 0) {
      return void res.status(404).json({ error: "Notification not found" });
    }

    res.json({ success: true, readAt: updated[0].readAt });
  } catch (err) {
    console.error("Mark notification read error:", err);
    res.status(500).json({ error: "Failed to mark notification read" });
  }
});

// Mark a task-style notification (e.g. "contractor payout due") complete via
// its dedicated checkmark. Distinct from /read: completing also marks it read
// (so the unread badge clears) but reading never auto-completes it.
router.post("/notifications/:id/complete", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return void res.status(400).json({ error: "Invalid notification id" });
    }

    const now = new Date();
    const updated = await db
      .update(notificationsTable)
      .set({ completedAt: now, readAt: sql`COALESCE(${notificationsTable.readAt}, ${now})` })
      .where(
        and(
          eq(notificationsTable.id, id),
          eq(notificationsTable.companyId, companyId),
          isNull(notificationsTable.workerId),
        ),
      )
      .returning({
        id: notificationsTable.id,
        completedAt: notificationsTable.completedAt,
        readAt: notificationsTable.readAt,
      });

    if (updated.length === 0) {
      return void res.status(404).json({ error: "Notification not found" });
    }

    res.json({ success: true, completedAt: updated[0].completedAt, readAt: updated[0].readAt });
  } catch (err) {
    console.error("Complete notification error:", err);
    res.status(500).json({ error: "Failed to complete notification" });
  }
});

// Undo a completion (uncheck the box). Leaves readAt untouched.
router.post("/notifications/:id/uncomplete", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return void res.status(400).json({ error: "Invalid notification id" });
    }

    const updated = await db
      .update(notificationsTable)
      .set({ completedAt: null })
      .where(
        and(
          eq(notificationsTable.id, id),
          eq(notificationsTable.companyId, companyId),
          isNull(notificationsTable.workerId),
        ),
      )
      .returning({ id: notificationsTable.id });

    if (updated.length === 0) {
      return void res.status(404).json({ error: "Notification not found" });
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Uncomplete notification error:", err);
    res.status(500).json({ error: "Failed to update notification" });
  }
});

router.delete("/notifications/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return void res.status(400).json({ error: "Invalid notification id" });
    }

    const deleted = await db
      .delete(notificationsTable)
      .where(
        and(
          eq(notificationsTable.id, id),
          eq(notificationsTable.companyId, companyId),
          isNull(notificationsTable.workerId),
        ),
      )
      .returning({ id: notificationsTable.id });

    if (deleted.length === 0) {
      return void res.status(404).json({ error: "Notification not found" });
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Delete notification error:", err);
    res.status(500).json({ error: "Failed to delete notification" });
  }
});

router.delete("/notifications", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const deleted = await db
      .delete(notificationsTable)
      .where(and(
        eq(notificationsTable.companyId, companyId),
        isNull(notificationsTable.workerId),
      ))
      .returning({ id: notificationsTable.id });

    res.json({ success: true, deleted: deleted.length });
  } catch (err) {
    console.error("Clear notifications error:", err);
    res.status(500).json({ error: "Failed to clear notifications" });
  }
});

export default router;
