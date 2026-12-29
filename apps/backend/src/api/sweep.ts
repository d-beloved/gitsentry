import express, {Request, Response} from "express";
import {requireInternalKey} from "./internalAuth";
import {analyzeSecuritySweep} from "../lib/ai";
import {getSweepDiff} from "../lib/github";
import {resolveSecurityContext} from "../lib/securityContext";
import {
  saveSweepScan,
  saveFindings,
  updateScanStatus,
  verifyRepoInstallation,
  getOrgByRepoId,
  getRepoRow,
  getScanSettings,
  saveUnreadPaths,
  tryClaimSweepTrial,
  refundSweepTrial,
  tryClaimMonthlySweep,
  refundMonthlySweep,
  recordAiUsage,
  recordFailedAiUsage,
} from "../db/queries";
import {hasScannableContent, splitIgnored} from "../lib/differ";
import {isIgnoredPath} from "../lib/repoSettings";
import {findSecrets} from "../lib/secretsDetector";
import {asyncRoute} from "./asyncRoute";
import type {AIAnalysisResult} from "../../../../packages/scanner-contract/types";
import {manualScanBlockReason} from "../lib/entitlement";

const router = express.Router();

const verifyInternalKey = requireInternalKey("sweep");

router.post(
  "/",
  verifyInternalKey,
  asyncRoute("sweep", async (req: Request, res: Response): Promise<void> => {
    const {
      repoId,
      branch = "main",
      installationId,
    } = req.body as {
      repoId?: string;
      branch?: string;
      installationId?: number;
    };

    if (!repoId || !installationId) {
      res
        .status(400)
        .json({error: "repoId and installationId are required"});
      return;
    }
    if (typeof branch !== "string" || !branch || branch.length > 255) {
      res.status(400).json({error: "Choose a branch to sweep"});
      return;
    }

    const repoOwned = await verifyRepoInstallation(repoId, installationId);
    if (!repoOwned) {
      res.status(403).json({error: "Forbidden"});
      return;
    }

    // Use the verified row's name; a caller-supplied one could point at another repo.
    const repoRow = await getRepoRow(repoId);
    if (!repoRow) {
      res.status(404).json({error: "Repo not found"});
      return;
    }
    const repoFullName = repoRow.full_name;

    // Free gets one lifetime trial; paid plans get a monthly quota.
    const SWEEP_LIMITS: Record<string, number> = {free: 1, starter: 1, pro: 10};

    const org = await getOrgByRepoId(repoId);
    const plan = org?.plan ?? "free";
    const isPro =
      plan === "pro" &&
      (org?.subscription_status === "active" || org?.subscription_status == null);

    if (!org) {
      res.status(403).json({error: "Organisation not found for this repo"});
      return;
    }

    // Same gates as PR scans: no lapsed orgs, no private repos on the free plan.
    const blocked = manualScanBlockReason(org, repoRow.is_private);
    if (blocked) {
      res.status(402).json({
        error:
          blocked === "subscription_inactive"
            ? "Your subscription is inactive. Update your payment method to run sweeps."
            : "Private repositories need a paid plan to be swept.",
        upgradeUrl: `${process.env.PRODUCT_URL}/dashboard/billing`,
      });
      return;
    }

    let claimedSweep = false;
    let usedMonthlyQuota = false;

    if (plan === "free") {
      claimedSweep = await tryClaimSweepTrial(org.id);
      if (!claimedSweep) {
        res.status(402).json({
          error: "Your 1 free security sweep has already been used. Upgrade to Starter or Pro for monthly sweeps.",
          upgradeUrl: `${process.env.PRODUCT_URL}/dashboard/billing`,
        });
        return;
      }
    } else {
      const sweepLimit = SWEEP_LIMITS[plan] ?? 1;
      claimedSweep = await tryClaimMonthlySweep(
        org.id, sweepLimit, plan, org.sweep_month ?? null,
        !!org.paddle_subscription_id,
      );
      usedMonthlyQuota = true;
      if (!claimedSweep) {
        const limitLabel = sweepLimit === 1 ? "1 sweep" : `${sweepLimit} sweeps`;
        res.status(402).json({
          error: `Monthly sweep limit reached (${limitLabel}/month on the ${plan} plan).${isPro ? "" : " Upgrade to Pro for 10 sweeps/month."}`,
          upgradeUrl: `${process.env.PRODUCT_URL}/dashboard/billing`,
        });
        return;
      }
    }

    const refund = () =>
      (usedMonthlyQuota ? refundMonthlySweep(org.id) : refundSweepTrial(org.id)).catch(() => {});

    const startedAt = Date.now();
    let scan: {id: string} | undefined;

    try {
      let fullDiff: string;
      try {
        fullDiff = await getSweepDiff(repoFullName, branch, installationId);
      } catch (err) {
        if ((err as {status?: number}).status !== 404) throw err;
        await refund();
        res.status(404).json({error: `Branch "${branch}" was not found on GitHub.`});
        return;
      }

      const settings = await getScanSettings({id: repoId});
      const {kept: diff, ignored, ignoredPaths} = splitIgnored(fullDiff ?? "", (path) =>
        isIgnoredPath(settings, path),
      );
      const ignoredSecrets = findSecrets(ignored);
      const hasCode = diff.length >= 10 && hasScannableContent(diff);
      if (!hasCode && !ignoredSecrets.length) {
        // No scan ran, so refund the slot.
        await refund();
        res.status(422).json({
          error: ignored
            ? "Only ignored files changed in the recent commits on this branch."
            : "No diff found — push some commits first",
        });
        return;
      }

      scan = await saveSweepScan(repoId, branch);

      const { repoSecurityContext, classification } = await resolveSecurityContext({
        repoId,
        repoFullName,
        branch,
        installationId,
        diff,
        scanId: scan.id,
      }).catch((err: Error) => {
        console.warn("[sweep] resolveSecurityContext failed — sweeping without it:", err.message);
        return { repoSecurityContext: "", classification: undefined };
      });

      const context = {
        repo: repoFullName,
        branch,
        triggerType: "security_sweep" as const,
        author: null,
        repoSecurityContext,
      };

      const result: AIAnalysisResult = hasCode
        ? await analyzeSecuritySweep(diff, context, classification)
        : {issues: [], summary: "Only ignored files changed, so they were checked for leaked secrets."};
      const issues = [...(result.issues ?? []), ...ignoredSecrets];
      const unread = result.paths_unread ?? [];
      const {
        summary = "",
        threat_model,
        attack_chains,
        recommendations,
        scan_mode,
        tokens_in = 0,
        tokens_out = 0,
        model_name,
        coverage,
        paths_read = [],
      } = result;

      let findings: Awaited<ReturnType<typeof saveFindings>> = [];
      if (issues.length > 0) {
        findings = await saveFindings(scan.id, issues);
      }

      recordAiUsage({
        surface: "security_sweep",
        model: model_name ?? "",
        tokensIn: tokens_in,
        tokensOut: tokens_out,
        scanId: scan.id,
        repoId,
      }).catch((err: Error) => console.error("[sweep] recordAiUsage failed:", err.message));

      if (unread.length) {
        await saveUnreadPaths(scan.id, unread).catch((err: Error) =>
          console.error("[sweep] saveUnreadPaths failed:", err.message),
        );
      }

      await updateScanStatus(scan.id, issues, Date.now() - startedAt, "complete", {
        tokensIn: tokens_in,
        tokensOut: tokens_out,
        modelName: model_name,
        // Files that didn't fit were never read, so their earlier findings stay open.
        examinedPaths: paths_read,
      });

      res.json({
        scanId: scan.id,
        branch,
        coverage,
        ignoredFiles: ignoredPaths.length,
        findings,
        summary,
        scan_mode,
        threat_model,
        attack_chains,
        recommendations,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? (err.stack ?? err.message) : String(err);
      console.error("[sweep] Failed:", errorMessage);
      recordFailedAiUsage(err, {surface: "security_sweep", scanId: scan?.id, repoId});
      if (scan) {
        await updateScanStatus(scan.id, [], 0, "failed", {
          failureReason: "pipeline_error",
          creditRefunded: true,
          errorDetail: errorMessage,
        }).catch(() => {});
      }
      await refund();
      // Never expose raw error messages to callers.
      res.status(500).json({error: "Sweep failed. Please try again."});
    }
  }),
);

export default router;
