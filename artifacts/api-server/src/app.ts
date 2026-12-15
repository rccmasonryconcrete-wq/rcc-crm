import express, { type Express } from "express";
import { apiNotFoundHandler, apiErrorHandler } from "./lib/apiErrorHandlers";
import cors from "cors";
import cookieParser from "cookie-parser";
import { authMiddleware } from "./middlewares/authMiddleware";
import { auditMiddleware } from "./middlewares/auditMiddleware";
import router from "./routes";
import storageRouter from "./routes/storage";
import leadContractsRouter from "./routes/lead-contracts";

const app: Express = express();

app.use(cors({ credentials: true, origin: true }));
app.use(cookieParser());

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
app.use(apiErrorHandler);

export default app;
