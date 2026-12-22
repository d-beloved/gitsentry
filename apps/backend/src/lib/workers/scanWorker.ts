import type Bull from "bull";
import { analyzeCode, AITimeoutError } from "../ai";
import {
  postPRReview,
  postCommitComment,
  postCheckRun,
  postUpgradeComment,
  postSkippedCheckRun,
  postIncompleteCheckRun,
  postSubscriptionPausedComment,
  hasRequiredCheck,
  setupBranchProtection,
  type SkippedScanReason,
} from "../github";
import { resolveSecurityContext } from "../securityContext";
import { extractScannablePaths, fingerprintChanges } from "../differ";
import { isSameIssue } from "../dedupe";
import { findRepeat } from "../repeatScan";
import {
  saveFindings,
  updateScanStatus,
  getOrgByRepoId,
  tryClaimScan,
  getPreviousPRCommentId,
  getOpenPRFindings,
  updateScanCommentId,
  recordAiUsage,
  recordFailedAiUsage,
  scanQuotaAlreadyClaimed,
  markScanQuotaClaimed,
  refundScanSlot,
  markScanStarted,
  getScanRefundState,
  saveDefaultBranch,
  saveInheritedFindings,
  recordScannedChanges,
  getUnreadPaths,
  saveUnreadPaths,
} from "../../db/queries";
import { notifyIfNeeded, notifyScanFailure } from "../notifier";
import { prCoverage, trackedElsewhere } from "../prComment";
import { isLapsedSubscription } from "../entitlement";
import type { ScanJobData, Finding } from "../../../../../packages/scanner-contract/types";

const SCAN_LIMITS: Record<string, number> = {free: 10, starter: 50, pro: 500};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`[worker] ${label} timed out after ${ms / 1000}s`)), ms),
    ),
  ]);
}

export interface ProcessScanOptions {
  /** Refunds wait for the final attempt, else a later success is a free scan. Defaults to always final (inline path). */
  isFinalAttempt?: (err: unknown) => boolean;
}

// Every early return must resolve the required check, or the PR blocks forever.
// Fire-and-forget: a GitHub hiccup must not fail a benign skip.
function releaseCheck(
  target: {prNumber?: number | null; commitSha?: string | null},
  repoFullName: string,
  installationId: number,
  org: {plan?: string | null; subscription_status?: string | null} | null,
  reason: SkippedScanReason,
  quota?: {plan: string; limit: number},
): void {
  if (target.prNumber == null || !target.commitSha || !hasRequiredCheck(org)) return;
  postSkippedCheckRun(repoFullName, target.commitSha, installationId, reason, quota).catch(
    (err: Error) => console.error(`[worker] postSkippedCheckRun(${reason}) failed:`, err.message),
  );
}

export const REPEAT_SUMMARY =
  "Every change here was already read by an earlier scan, so its results still stand and no scan was used.";

/** Answers a PR push from earlier scans when nothing in it is new. False means it must be scanned. */
async function answerFromEarlierScans(
  data: ScanJobData & {prNumber: number},
  isPro: boolean,
): Promise<boolean> {
  const {scanId, repoId, repoFullName, diff, installationId, prNumber, commitSha, incremental} = data;

  let priorOpen: Finding[];
  let inherited: Finding[];
  try {
    priorOpen = await getOpenPRFindings(repoId, prNumber, scanId);
    const repeat = await findRepeat(repoId, diff, priorOpen);
    if (!repeat) return false;
    inherited = await saveInheritedFindings(scanId, repoId, repeat.inherited);
  } catch (err) {
    console.error(`[worker] Repeat check failed for ${scanId} — scanning:`, (err as Error).message);
    return false;
  }

  const unread = incremental ? await getUnreadPaths(repoId, prNumber, scanId) : [];
  if (unread.length) await saveUnread(scanId, unread);
  const recorded = await updateScanStatus(scanId, inherited, 0, "skipped", {
    failureReason: "already_scanned",
  });
  if (!recorded) return true;
  console.log(`[worker] Scan ${scanId} skipped: every change already scanned`);

  const coverage = prCoverage(unread);
  if (commitSha && isPro) {
    await postCheckRun(repoFullName, commitSha, inherited, priorOpen, installationId, coverage).catch(
      (err: Error) => console.error("[worker] check run failed:", err.message),
    );
  }
  try {
    const existing = await getPreviousPRCommentId(repoId, prNumber);
    const nothingToSay = !inherited.length && !priorOpen.length && !unread.length;
    if (existing && nothingToSay && !existing.hadFindings) return true;
    const trackedIn = await trackedElsewhere([...inherited, ...priorOpen], prNumber);
    const commentId = await withTimeout(
      postPRReview(
        repoFullName, prNumber, inherited, priorOpen, REPEAT_SUMMARY, scanId, installationId,
        existing?.commentId ?? null, coverage, trackedIn,
      ),
      30_000,
      "postPRReview",
    );
    await updateScanCommentId(scanId, commentId);
  } catch (err) {
    console.error("[worker] repeat comment failed:", (err as Error).message);
  }
  return true;
}

function saveUnread(scanId: string, paths: string[]): Promise<void> {
  return saveUnreadPaths(scanId, paths).catch((err: Error) =>
    console.error("[worker] saveUnreadPaths failed:", err.message),
  );
}

export async function processScanJob(
  data: ScanJobData,
  options: ProcessScanOptions = {},
): Promise<void> {
  const isFinalAttempt = options.isFinalAttempt ?? ((): boolean => true);
  const {
    scanId,
    repoId,
    repoFullName,
    diff,
    context,
    installationId,
    prNumber,
    commitSha,
    branch,
    triggerType,
    quotaAlreadyClaimed,
  } = data;
  const startedAt = Date.now();

  // A reaped row was already refunded and reported failed. Return, don't throw:
  // a throw would retry and re-refund an already-terminal scan.
  if (!(await markScanStarted(scanId))) {
    console.warn(`[worker] Scan ${scanId} was reaped before pickup — abandoning`);
    return;
  }

  try {
    const org = await getOrgByRepoId(repoId);
    const isPro =
      org?.plan === "pro" &&
      (org?.subscription_status === "active" || org?.subscription_status == null);
    const scanLimit = SCAN_LIMITS[org?.plan ?? "free"] ?? SCAN_LIMITS.free;

    // Lapsed: record an explicit skip (never "clean"), no credit claimed.
    if (!quotaAlreadyClaimed && org && isLapsedSubscription(org)) {
      console.log(`[worker] Scan ${scanId} skipped: subscription ${org.subscription_status}`);
      await updateScanStatus(scanId, [], 0, "skipped", { failureReason: "subscription_inactive" });
      releaseCheck({prNumber, commitSha}, repoFullName, installationId, org, "subscription_inactive");
      // PRs are merging unscanned, so also comment; updated in place.
      if (prNumber != null) {
        (async () => {
          try {
            const existing = await getPreviousPRCommentId(repoId, prNumber);
            const commentId = await postSubscriptionPausedComment(
              repoFullName, prNumber, installationId, existing?.commentId ?? null,
            );
            await updateScanCommentId(scanId, commentId);
          } catch (err) {
            console.error("[worker] postSubscriptionPausedComment failed:", (err as Error).message);
          }
        })();
      }
      return;
    }

    // Callers that claimed atomically (rescan, issue_comment) set quotaAlreadyClaimed.
    if (!quotaAlreadyClaimed) {
      if (!org) {
        // Fail closed: without an org, quota can't be enforced.
        console.log(`[worker] Scan ${scanId} skipped: no org record (installation incomplete)`);
        await updateScanStatus(scanId, [], 0, "skipped", { failureReason: "no_org" });
        // Not gated on hasRequiredCheck: a stray grey check beats an unmergeable PR.
        if (prNumber != null && commitSha) {
          postSkippedCheckRun(repoFullName, commitSha, installationId, "no_org").catch(
            (err: Error) => console.error("[worker] postSkippedCheckRun(no_org) failed:", err.message),
          );
        }
        return;
      }
      // A Bull retry must not consume a second slot.
      const alreadyClaimed = await scanQuotaAlreadyClaimed(scanId);
      if (!alreadyClaimed) {
        // Before the claim, so a repeat costs nothing and is still answered when the quota is used up.
        const mayRepeat = prNumber != null && !data.requestedByUser && !data.omittedPaths?.length;
        if (mayRepeat && (await answerFromEarlierScans({...data, prNumber}, isPro))) return;

        const claimed = await tryClaimScan(
          org.id, scanLimit, org.plan ?? "free", org.scan_month ?? null,
          !!org.paddle_subscription_id,
        );
        if (!claimed) {
          console.log(
            `[worker] Scan ${scanId} skipped: ${org.plan ?? "free"} limit (${scanLimit}/month) reached`,
          );
          await updateScanStatus(scanId, [], 0, "skipped", { failureReason: "quota_exceeded" });
          releaseCheck({prNumber, commitSha}, repoFullName, installationId, org, "quota_exceeded", {
            plan: org.plan ?? "free",
            limit: scanLimit,
          });
          (async () => {
            try {
              const existingCommentId =
                prNumber != null ? (await getPreviousPRCommentId(repoId, prNumber))?.commentId ?? null : null;
              const commentId = await postUpgradeComment(
                repoFullName,
                {prNumber, commitSha},
                installationId,
                org.plan ?? "free",
                scanLimit,
                existingCommentId,
              );
              if (commentId) await updateScanCommentId(scanId, commentId);
            } catch (err) {
              console.error("[worker] upgrade comment failed:", (err as Error).message);
            }
          })();
          return;
        }
        await markScanQuotaClaimed(scanId);
      }
    }

    const { repoSecurityContext, classification } = await resolveSecurityContext({
      repoId,
      repoFullName,
      branch,
      installationId,
      diff,
      scanId,
    }).catch((err: Error) => {
      console.warn("[worker] resolveSecurityContext failed — scanning without it:", err.message);
      return { repoSecurityContext: "", classification: undefined };
    });

    if (classification) {
      console.log(
        `[worker] Classified ${repoFullName} as ${classification.project_type} (${classification.confidence}) — ${classification.reasoning}`,
      );
    }

    const result = await analyzeCode(diff, {
      ...context,
      repoSecurityContext,
    }, { classification, omittedPaths: data.omittedPaths });
    const { summary, tokens_in, tokens_out, model_name } = result;

    recordAiUsage({
      surface: "pr_scan",
      model: model_name ?? "",
      tokensIn: tokens_in ?? 0,
      tokensOut: tokens_out ?? 0,
      scanId,
      repoId,
    }).catch((err: Error) => console.error("[worker] recordAiUsage(pr_scan) failed:", err.message));

    // A `synchronize` scan reads only the incremental diff, usually a slice of the PR,
    // and a large PR may not be read in full.
    const examinedPaths = result.paths_read ?? extractScannablePaths(diff);
    const unreadNow = result.paths_unread ?? [];

    const [previousComment, priorOpen, unreadBefore] = await Promise.all([
      prNumber != null ? getPreviousPRCommentId(repoId, prNumber) : Promise.resolve(null),
      prNumber != null
        ? getOpenPRFindings(repoId, prNumber, scanId).catch((err: Error) => {
            console.error("[findings] getOpenPRFindings failed:", err.message);
            return [] as Finding[];
          })
        : Promise.resolve([] as Finding[]),
      // One hunk of a file doesn't make up for the rest of it, so only a full diff clears these.
      prNumber != null && data.incremental
        ? getUnreadPaths(repoId, prNumber, scanId)
        : Promise.resolve([] as string[]),
    ]);
    const unread = [...new Set([...unreadBefore, ...unreadNow])];
    const coverage = prCoverage(unread, result.coverage);

    // Secrets are still pattern-matched in unread files, whose open findings carry over below:
    // don't list those again.
    const unreadFiles = new Set(unreadNow);
    const issues = result.issues.filter(
      (issue) =>
        !unreadFiles.has(issue.file_path) || !priorOpen.some((prior) => isSameIssue(issue, prior)),
    );
    const saved = issues.length > 0 ? await saveFindings(scanId, issues) : [];

    // An issue already dismissed elsewhere stays off this PR too.
    const findings = saved.filter((f) => !f.is_false_positive);

    // Findings in files this scan didn't re-read carry forward rather than vanish.
    const examined = new Set(examinedPaths);
    const reportedNow = new Set(findings.map((f) => f.file_path));
    const carried = priorOpen.filter(
      (f) =>
        !examined.has(f.file_path) &&
        (!reportedNow.has(f.file_path) || unreadFiles.has(f.file_path)),
    );

    if (carried.length) {
      console.log(
        `[worker] Scan ${scanId} carrying ${carried.length} open finding(s) in files it did not re-read: ${[
          ...new Set(carried.map((f) => f.file_path)),
        ].join(", ")}`,
      );
    }

    if (prNumber != null) {
      const existingCommentId = previousComment?.commentId ?? null;

      // findings_count alone misses carried findings shown with count 0, which
      // would freeze the comment on a since-fixed finding.
      const commentShowsFindings = !!previousComment?.hadFindings || priorOpen.length > 0;

      const skipCleanUpdate =
        findings.length === 0 &&
        carried.length === 0 &&
        unread.length === 0 &&
        !!existingCommentId &&
        !commentShowsFindings;
      if (!skipCleanUpdate) {
        const trackedIn = await trackedElsewhere([...findings, ...carried], prNumber);
        const commentId = await withTimeout(
          postPRReview(repoFullName, prNumber, findings, carried, summary, scanId, installationId, existingCommentId, coverage, trackedIn),
          30_000,
          "postPRReview",
        );
        updateScanCommentId(scanId, commentId).catch((err: Error) =>
          console.error("[worker] updateScanCommentId failed:", err.message),
        );
      }
    } else if (commitSha) {
      await withTimeout(
        postCommitComment(repoFullName, commitSha, findings, summary, scanId, installationId),
        30_000,
        "postCommitComment",
      );
    }

    // Issues already on record from another PR or branch were alerted on then.
    const fresh = findings.filter((f) => !f.duplicate_of);
    // The review is already posted, so an alert failure must not fail the scan.
    if (fresh.length > 0) {
      await withTimeout(
        notifyIfNeeded(repoId, repoFullName, fresh, triggerType, branch, scanId),
        30_000,
        "notifyIfNeeded",
      ).catch((err: Error) => console.error("[worker] notifyIfNeeded failed:", err.message));
    }

    if (prNumber != null && commitSha && isPro) {
      // Lazy setup for repos installationRepositories never saw.
      setupBranchProtection(repoFullName, installationId)
        .then((protectedBranch) => saveDefaultBranch(repoFullName, protectedBranch))
        .catch((err: Error) =>
          console.error("[worker] lazy branch protection setup failed:", err.message),
        );
      postCheckRun(repoFullName, commitSha, findings, carried, installationId, coverage).catch((err: Error) =>
        console.error("[worker] check run failed:", err.message),
      );
    }

    if (unread.length) await saveUnread(scanId, unread);
    const completed = await updateScanStatus(scanId, findings, Date.now() - startedAt, "complete", {
      tokensIn: tokens_in ?? 0,
      tokensOut: tokens_out ?? 0,
      modelName: model_name,
      examinedPaths,
    });

    // Only what a finished scan read in full may excuse a later push from being scanned.
    if (completed && result.paths_read?.length) {
      const read = new Set(result.paths_read);
      await recordScannedChanges(
        repoId, scanId, fingerprintChanges(diff).filter((c) => read.has(c.path)),
      ).catch((err: Error) => console.error("[worker] recordScannedChanges failed:", err.message));
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[worker] Scan ${scanId} failed:`, errorMessage);
    recordFailedAiUsage(err, {surface: "pr_scan", scanId, repoId});

    // A pipeline failure must never cost the customer a scan.
    const org = await getOrgByRepoId(repoId).catch(() => null);

    // One refund per claimed slot, ever: credit_refunded stops a later attempt
    // or the reaper from releasing the same slot twice.
    const refundState = await getScanRefundState(scanId).catch(() => ({
      quotaClaimed: false,
      creditRefunded: true,
    }));
    const slotClaimed = quotaAlreadyClaimed || refundState.quotaClaimed;
    // Hold the slot while a retry is still coming.
    const finalAttempt = isFinalAttempt(err);
    const shouldRefund =
      finalAttempt && !!org && slotClaimed && !refundState.creditRefunded;
    if (!finalAttempt) {
      console.log(
        `[worker] Scan ${scanId} failed but will be retried — holding its quota slot`,
      );
    }

    // Status first: it's the guarded write, false if the reaper already owns
    // (and refunded) the row.
    const written = await updateScanStatus(scanId, [], Date.now() - startedAt, "failed", {
      failureReason: "pipeline_error",
      creditRefunded: shouldRefund,
      errorDetail: errorMessage,
    }).catch(() => false);

    let creditRefunded = false;
    if (written && shouldRefund && org) {
      await refundScanSlot(
        org.id, org.plan ?? "free", org.scan_month ?? null,
        !!org.paddle_subscription_id,
      ).catch(() => {});
      creditRefunded = true;
    }

    if (creditRefunded) {
      notifyScanFailure(repoId, repoFullName, "pipeline_error", true, scanId).catch((e: Error) =>
        console.error("[worker] notifyScanFailure failed:", e.message),
      );
    }

    // Unlike skips, a failed scan holds the gate. Final attempt only, so a red
    // check doesn't sit beside a later attempt's success.
    if (finalAttempt && prNumber != null && commitSha && hasRequiredCheck(org)) {
      postIncompleteCheckRun(repoFullName, commitSha, installationId, creditRefunded).catch(
        (e: Error) => console.error("[worker] postIncompleteCheckRun failed:", e.message),
      );
    }

    throw err;
  }
}

// A timeout will recur on identical input and stall the queue, so don't retry.
// Parse failures are transient and keep their retries.
function isTerminalScanError(err: unknown): boolean {
  return err instanceof AITimeoutError;
}

export default async function scanWorkerProcessor(
  job: Bull.Job<ScanJobData>,
): Promise<void> {
  // Bull increments attemptsMade only after a throw, so it's 0 on the first run.
  const maxAttempts = job.opts?.attempts ?? 1;
  const lastAttempt = job.attemptsMade + 1 >= maxAttempts;

  try {
    await processScanJob(job.data, {
      isFinalAttempt: (err) => lastAttempt || isTerminalScanError(err),
    });
  } catch (err) {
    if (isTerminalScanError(err)) {
      console.warn(
        `[worker] Job ${job.id} hit a terminal error — not retrying: ${(err as Error).message}`,
      );
      // discard() only sets a flag; the throw below still fails the job.
      job.discard();
    }
    throw err;
  }
}
