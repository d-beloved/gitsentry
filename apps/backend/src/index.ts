import express, {Request, Response} from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import webhookRouter from "./webhooks/router";
import {startDeliveryRecovery} from "./webhooks/missedDeliveries";
import {startOpenPRCatchUp} from "./webhooks/openPRs";
import sweepRouter from "./api/sweep";
import rescanRouter from "./api/rescan";
import evalRouter from "./api/eval";
import prCommentRouter from "./api/prComment";
import {startPlanEnds} from "./lib/planEnds";
import {startClaimPurge, startReaper, startRepoPurge} from "./lib/reaper";
import {startSettleQueue} from "./lib/settle";
import {startAiSettingsSync} from "./lib/aiSettings";

// Log a stray rejection instead of letting it kill in-flight inline scans.
process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandled rejection:", reason);
});

const app = express();

// Behind a reverse proxy; without this express-rate-limit throws on
// X-Forwarded-For and leaves requests hanging.
app.set("trust proxy", 1);

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
  : ["http://localhost:3201"];

app.use(cors({origin: ALLOWED_ORIGINS, credentials: true}));

function limiter(max: number) {
  return rateLimit({
    windowMs: 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: {error: "Too many requests"},
  });
}

// Runs before signature checks, and GitHub delivers from a handful of IPs.
const webhookLimiter = limiter(600);
// Separate instances so one endpoint's traffic never spends another's budget.
const sweepLimiter = limiter(5);
const evalLimiter = limiter(5);
// Dashboard-driven, one call per triage action from the web app's server IPs.
const rescanLimiter = limiter(120);
const internalLimiter = limiter(60);

app.use(
  express.json({
    verify: (req: Request, _res: Response, buf: Buffer) => {
      req.rawBody = buf;
    },
  }),
);

app.get("/health", (_req: Request, res: Response) =>
  res.json({status: "ok", service: "gitsentry-dev-backend"}),
);

app.use("/webhook", webhookLimiter, webhookRouter);
app.use("/api/sweep", sweepLimiter, sweepRouter);
app.use("/api/rescan", rescanLimiter, rescanRouter);
app.use("/api/eval", evalLimiter, evalRouter);
app.use("/api/pr-comment", internalLimiter, prCommentRouter);

app.use((_req: Request, res: Response) =>
  res.status(404).json({error: "Not found"}),
);

const PORT = process.env.PORT || 3200;
app.listen(PORT, () => {
  console.log(`Gitsentry.dev backend listening on port ${PORT}`);
  console.log(`Webhook endpoint: POST http://localhost:${PORT}/webhook`);
  startSettleQueue();
  startReaper();
  startClaimPurge();
  startRepoPurge();
  startPlanEnds();
  startAiSettingsSync();
  startDeliveryRecovery();
  startOpenPRCatchUp();
});

export default app;
