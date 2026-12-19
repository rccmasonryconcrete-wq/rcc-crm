import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { apiNotFoundHandler, apiErrorHandler } from "./lib/apiErrorHandlers";
import cors from "cors";
import cookieParser from "cookie-parser";
import { authMiddleware } from "./middlewares/authMiddleware";
import { auditMiddleware } from "./middlewares/auditMiddleware";
import router from "./routes";
import { connectWebhookHandler, stripeWebhookHandler } from "./routes/billing";
import storageRouter from "./routes/storage";
import leadContractsRouter from "./routes/lead-contracts";

const app: Express = express();

app.use(cors({ credentials: true, origin: true }));
app.use(cookieParser());

// Stripe webhook needs the raw request body to verify Stripe's signature,
// so it is registered before the JSON parser and before auth.
app.post("/api/billing/webhook", express.raw({ type: "application/json" }), stripeWebhookHandler);
app.post("/api/billing/connect-webhook", express.raw({ type: "application/json" }), connectWebhookHandler);

app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true, limit: "20mb" }));
app.use(authMiddleware);
app.use(auditMiddleware);

app.use("/api", router);
app.use("/api", storageRouter);
app.use("/api", leadContractsRouter);

// Unknown /api routes return JSON, and any unhandled route error is logged
// and returned as a JSON { error } payload — never Express's HTML pages.
app.use("/api", apiNotFoundHandler);

// Serve the CRM app itself (the built React frontend) from this same server.
// On Replit a separate static service did this; on Render one web service
// handles both /api and the app. FRONTEND_DIR overrides the default location;
// when the folder isn't there (tests, API-only runs) this is skipped.
const frontendDir = process.env.FRONTEND_DIR
  ? path.resolve(process.env.FRONTEND_DIR)
  : path.resolve(process.cwd(), "artifacts/masonry-crm/dist/public");
if (fs.existsSync(path.join(frontendDir, "index.html"))) {
  app.use(
    express.static(frontendDir, {
      index: false,
      setHeaders(res, filePath) {
        // Hashed build assets never change; everything else (index.html,
        // the service worker, manifest) must be re-checked so updates show up.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );
  // Single-page app: any other GET that isn't an API call gets index.html
  // and the app's router takes it from there.
  app.use((req, res, next) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || req.path.startsWith("/api")) return next();
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(frontendDir, "index.html"));
  });
}

app.use(apiErrorHandler);

export default app;
