import express, { Request, Response } from "express";
import crypto from "crypto";
import { handlePR } from "./pullRequest";
import { handleCheckRun } from "./checkRun";
import { handleInstallation } from "./installation";
import { handleInstallationRepositories } from "./installationRepositories";
import { handleRepository } from "./repository";
import { handleGithubAppAuthorization } from "./githubAppAuthorization";
import { handleIssueComment } from "./issueComment";
import { claimWebhookKey, releaseWebhookKey } from "../db/queries";

const router = express.Router();

function verifySignature(req: Request): boolean {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  // Unset secret would HMAC over "undefined", which an attacker can replicate.
  if (!secret) {
    console.error("[webhook] GITHUB_WEBHOOK_SECRET is not configured — rejecting request");
    return false;
  }

  const sig = req.headers["x-hub-signature-256"];
  if (!sig) return false;

  if (!req.rawBody) return false;

  const hmac = crypto.createHmac("sha256", secret);
  const digest = "sha256=" + hmac.update(req.rawBody).digest("hex");

  try {
    return crypto.timingSafeEqual(Buffer.from(sig as string), Buffer.from(digest));
  } catch {
    return false;
  }
}

router.post("/", async (req: Request, res: Response): Promise<void> => {
  if (!verifySignature(req)) {
    console.warn("Webhook signature verification failed");
    res.status(401).json({ error: "Invalid signature" });
    return;
  }

  const event = req.headers["x-github-event"] as string;
  const delivery = req.headers["x-github-delivery"] as string;

  res.sendStatus(202);

  console.log(`[webhook] event=${event} delivery=${delivery}`);

  await processDelivery(event, delivery, req.body);
});

/** Handles one delivery at most once, whether GitHub reached us or we fetched it from its log. */
export async function processDelivery(
  event: string,
  delivery: string | undefined,
  payload: Record<string, unknown> | (() => Promise<Record<string, unknown> | null>),
): Promise<"handled" | "skipped" | "failed"> {
  // GitHub retries and manual redeliveries reuse the delivery ID.
  const claimKey = delivery ? `delivery:${delivery}` : null;
  if (claimKey && !(await claimWebhookKey(claimKey))) {
    console.log(`[webhook] Skipping repeated delivery ${delivery}`);
    return "skipped";
  }

  try {
    const body = typeof payload === "function" ? await payload() : payload;
    if (!body) return "skipped";
    if (event === "pull_request") await handlePR(body);
    if (event === "check_run") await handleCheckRun(body);
    if (event === "installation") await handleInstallation(body);
    if (event === "installation_repositories") await handleInstallationRepositories(body);
    if (event === "repository") await handleRepository(body);
    if (event === "github_app_authorization") await handleGithubAppAuthorization(body);
    if (event === "issue_comment") await handleIssueComment(body);
    return "handled";
  } catch (err) {
    console.error(`[webhook] error processing event=${event} delivery=${delivery}:`, err);
    // Freed so a manual redelivery from GitHub can retry it.
    if (claimKey) await releaseWebhookKey(claimKey);
    return "failed";
  }
}

export default router;
