import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, employeeApplicationsTable, companiesTable } from "@workspace/db";
import { eq, desc, and } from "drizzle-orm";
import { sendOutlookEmail } from "../lib/outlookClient";
import { getCompanyEmailIdentity } from "../lib/companyEmail";
import { getSessionId, getSession } from "../lib/auth";
import { paramString } from "../lib/requireString";

const router: IRouter = Router();

async function resolveAdminEmail(companyId: number | null | undefined): Promise<string> {
  const identity = await getCompanyEmailIdentity(companyId);
  return identity.email || process.env.ADMIN_EMAIL || "rccmanagement@outlook.com";
}

async function requireAdminPortal(req: Request, res: Response, next: NextFunction) {
  const sid = getSessionId(req);
  if (!sid) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const session = await getSession(sid);
  if (!session?.pinVerified || session?.verifiedPortal !== "admin") {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

router.get("/applications", requireAdminPortal, async (req: Request, res: Response) => {
  const companyId = req.user?.companyId;
  if (!companyId) { res.status(401).json({ error: "No company context" }); return; }
  const applications = await db.select().from(employeeApplicationsTable)
    .where(eq(employeeApplicationsTable.companyId, companyId))
    .orderBy(desc(employeeApplicationsTable.createdAt));
  res.json(applications);
});

router.post("/applications/:companyId", async (req: Request, res: Response) => {
  const companyId = parseInt(paramString(req.params.companyId, "companyId"), 10);
  const { email, fullName } = req.body as { email?: string; fullName?: string };

  if (!email || !fullName) {
    res.status(400).json({ error: "Email and full name are required" });
    return;
  }

  if (!Number.isInteger(companyId) || companyId <= 0) {
    res.status(400).json({ error: "Invalid company" });
    return;
  }

  const [company] = await db
    .select({ id: companiesTable.id })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));
  if (!company) {
    res.status(400).json({ error: "Invalid company" });
    return;
  }

  const [application] = await db
    .insert(employeeApplicationsTable)
    .values({ email, fullName, companyId })
    .returning();

  try {
    const adminEmail = await resolveAdminEmail(companyId);
    await sendOutlookEmail({
      to: adminEmail,
      subject: `New Employee Application: ${fullName}`,
      html: `
        <h2>New Employee Application</h2>
        <p><strong>Name:</strong> ${fullName}</p>
        <p><strong>Email:</strong> ${email}</p>
        <p><strong>Submitted:</strong> ${new Date().toLocaleString()}</p>
        <hr />
        <p>Log in to the Admin Portal to review this application.</p>
        <p style="color: #666; font-size: 12px;">Please remind the applicant to send their W-9 / W-2 forms to ${adminEmail}</p>
      `,
      companyId,
    });
  } catch (err) {
    console.error("Failed to send application email:", err);
  }

  res.json(application);
});

router.put("/applications/:id", requireAdminPortal, async (req: Request, res: Response) => {
  const id = parseInt(paramString(req.params.id, "id"));
  const { status, notes } = req.body as { status?: string; notes?: string };

  if (!status || !["approved", "denied"].includes(status)) {
    res.status(400).json({ error: "Status must be 'approved' or 'denied'" });
    return;
  }

  const companyId = req.user?.companyId;
  if (!companyId) { res.status(401).json({ error: "No company context" }); return; }
  const conditions = and(eq(employeeApplicationsTable.id, id), eq(employeeApplicationsTable.companyId, companyId));

  const [updated] = await db
    .update(employeeApplicationsTable)
    .set({ status, notes: notes || null })
    .where(conditions)
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Application not found" });
    return;
  }

  try {
    const statusText = status === "approved" ? "Approved" : "Denied";
    const adminEmail = await resolveAdminEmail(companyId);
    await sendOutlookEmail({
      to: updated.email,
      subject: `Your Employee Application has been ${statusText}`,
      html: `
        <h2>Application ${statusText}</h2>
        <p>Hello ${updated.fullName},</p>
        <p>Your employee application has been <strong>${statusText.toLowerCase()}</strong>.</p>
        ${status === "approved" ? `
          <p>Welcome to the team! Your employer will share a one-time setup code with you separately. On your first visit to the Worker Portal, enter your email and that code to choose your own private password — that email + password combination is how you'll sign in from then on.</p>
          <p><strong>Important:</strong> Please send your W-9 / W-2 forms to <a href="mailto:${adminEmail}">${adminEmail}</a></p>
        ` : `
          ${notes ? `<p>Notes: ${notes}</p>` : ""}
          <p>If you have questions, please contact us at <a href="mailto:${adminEmail}">${adminEmail}</a></p>
        `}
      `,
      companyId,
    });
  } catch (err) {
    console.error("Failed to send status email:", err);
  }

  res.json(updated);
});

export default router;
