import { Router, type IRouter, type Request } from "express";
import { requireOfficeAdmin } from "../lib/officeAdmin";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";
import { disconnectQuickbooks, finishQuickbooksConnect, quickbooksAuthUrl, quickbooksAvailable, quickbooksStatus, syncQuickbooks } from "../lib/quickbooks";

const router: IRouter = Router();
router.use("/quickbooks", requireOfficeAdmin);

// Must match the redirect address saved in the Intuit app exactly.
const redirectUri = (req: Request) => `${getTrustedPublicBaseUrl(req)}/api/quickbooks/callback`;

router.get("/quickbooks/status", async (req, res) => {
  res.json(await quickbooksStatus(req.user!.companyId!));
});

router.post("/quickbooks/connect", async (req, res) => {
  if (!quickbooksAvailable()) return void res.status(400).json({ error: "QuickBooks isn't switched on for this CRM yet." });
  res.json({ url: await quickbooksAuthUrl(req.user!.companyId!, redirectUri(req)) });
});

router.get("/quickbooks/callback", async (req, res) => {
  const { code, state, realmId } = req.query;
  let result = "failed";
  if (typeof code === "string" && typeof state === "string" && typeof realmId === "string") {
    try {
      await finishQuickbooksConnect(req.user!.companyId!, { code, state, realmId }, redirectUri(req));
      result = "connected";
    } catch (err) {
      console.error("[quickbooks] Connect failed:", err);
    }
  }
  res.redirect(`/setup?quickbooks=${result}`);
});

router.post("/quickbooks/sync", async (req, res) => {
  try {
    await syncQuickbooks(req.user!.companyId!);
  } catch (err) {
    console.error("[quickbooks] Sync failed:", err);
  }
  res.json(await quickbooksStatus(req.user!.companyId!));
});

router.post("/quickbooks/disconnect", async (req, res) => {
  await disconnectQuickbooks(req.user!.companyId!);
  res.json(await quickbooksStatus(req.user!.companyId!));
});

export default router;
