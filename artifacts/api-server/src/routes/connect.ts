import { Router, type IRouter } from "express";
import { billingEnabled } from "../lib/billing";
import { getConnectStatus, startConnectOnboarding } from "../lib/connect";
import { requireOfficeAdmin } from "../lib/officeAdmin";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";

// The contractor's own Stripe account, for taking client payments.
const router: IRouter = Router();
router.use("/connect", requireOfficeAdmin);

router.get("/connect/status", async (req, res) => {
  try {
    res.json(await getConnectStatus(req.user!.companyId!, req.query.refresh === "1"));
  } catch (err) {
    console.error("[connect] Status failed:", err);
    res.status(500).json({ error: "Could not check your Stripe account." });
  }
});

router.post("/connect/start", async (req, res) => {
  if (!billingEnabled()) {
    res.status(400).json({ error: "Online payments aren't switched on for this CRM yet." });
    return;
  }
  try {
    res.json({ url: await startConnectOnboarding(req.user!.companyId!, getTrustedPublicBaseUrl(req)) });
  } catch (err) {
    console.error("[connect] Could not start onboarding:", err);
    res.status(502).json({ error: "Stripe couldn't open the setup page. Please try again in a few minutes." });
  }
});

export default router;
