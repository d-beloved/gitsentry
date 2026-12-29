import {warnIfQuotaLow} from "../quotaAlert";
import type Bull from "bull";
import { analyzeCode, AITimeoutError } from "../ai";
import {
  postPRReview,
  postCommitComment,
  postCheckRun,
  postUpgradeComment,
  postSkippedCheckRun,
  postIncompleteCheckRun,
  postCheckProgress,
  postSubscriptionPausedComment,
  getFileAt,
  hasRequiredCheck,
  type SkippedScanReason,
} from "../github";
import { resolveSecurityContext } from "../securityContext";
import { extractScannablePaths, fingerprintChanges, hasScannableContent, splitIgnored } from "../differ";
import { isIgnoredPath, withoutIgnored, type RepoScanSettings } from "../repoSettings";
import { findSecrets } from "../secretsDetector";
import { isSameIssue } from "../dedupe";
import { findUnreadIssues } from "../unreadIssues";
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
  getScanSettings,
  markScanCreditRefunded,
  saveInheritedFindings,
  recordScannedChanges,
  getUnreadPaths,
  saveUnreadPaths,
} from "../../db/queries";
import { notifyIfNeeded, notifyScanFailure } from "../notifier";
import { ignoredNote, prCoverage, stillUnread, trackedElsewhere } from "../prComment";
import { isLapsedSubscription, releaseClaimedScanSlot } from "../entitlement";
import {protectRepo} from "../branchProtection";
import {scanLimitFor} from "../scanLimit";
import type { AIAnalysisResult, ScanJobData, Finding } from "../../../../../packages/scanner-contract/types";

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
  settings: RepoScanSettings,
  ignoredPaths: string[],
): Promise<boolean> {
  const {scanId, repoId, repoFullName, diff, installationId, prNumber, commitSha, incremental} = data;

  let priorOpen: Finding[];
  let inherited: Finding[];
  try {
    priorOpen = withoutIgnored(settings, await getOpenPRFindings(repoId, prNumber, scanId));
    // This push may remove a secret from an ignored file; only a scan can clear it.
    if (priorOpen.some((f) => ignoredPaths.includes(f.file_path))) return false;
    const repeat = await findRepeat(repoId, diff, priorOpen);
    if (!repeat) return false;
    inherited = await saveInheritedFindings(scanId, repoId, withoutIgnored(settings, repeat.inherited));
  } catch (err) {
    console.error(`[worker] Repeat check failed for ${scanId} — scanning:`, (err as Error).message);
    return false;
  }

  const unread = incremental ? stillUnread(settings, await getUnreadPaths(repoId, prNumber, scanId)) : [];
  if (unread.length) await saveUnread(scanId, unread);
  const recorded = await updateScanStatus(scanId, inherited, 0, "skipped", {
    failureReason: "already_scanned",
  });
  if (!recorded) return true;
  console.log(`[worker] Scan ${scanId} skipped: every change already scanned`);

  const coverage = prCoverage(unread, undefined, ignoredNote(settings, ignoredPaths.length, !!incremental));
  if (commitSha && isPro) {
    await postCheckRun(
      repoFullName, commitSha, inherited, priorOpen, installationId, coverage, settings.blockOn,
    ).catch(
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

const SECRETS_ONLY_SUMMARY =
  "Only ignored files changed, so they were checked for leaked secrets and nothing else. No scan was used.";

/**
 * A push that touches only ignored files and leaks no secret. Recorded as not scanned, never clean.
 * False means a secret found earlier may have been fixed here, so the result must be worked out.
 */
async function answerIgnoredOnly(
  data: ScanJobData,
  org: Awaited<ReturnType<typeof getOrgByRepoId>>,
  settings: RepoScanSettings,
  ignoredPaths: string[],
): Promise<boolean> {
  const {scanId, repoId, repoFullName, installationId, prNumber, commitSha, incremental, omittedPaths} = data;
  const priorOpen =
    prNumber != null ? withoutIgnored(settings, await getOpenPRFindings(repoId, prNumber, scanId)) : [];
  if (priorOpen.some((f) => ignoredPaths.includes(f.file_path))) return false;

  const before =
    prNumber != null && incremental ? stillUnread(settings, await getUnreadPaths(repoId, prNumber, scanId)) : [];
  const unread = [...new Set([...before, ...(omittedPaths ?? [])])];
  if (unread.length) await saveUnread(scanId, unread);
  const recorded = await updateScanStatus(scanId, [], 0, "skipped", {failureReason: "ignored_paths"});
  if (!recorded) return true;
  console.log(`[worker] Scan ${scanId} skipped: only ignored files changed`);

  if (prNumber != null && commitSha && hasRequiredCheck(org) && (priorOpen.length || unread.length)) {
    const coverage = prCoverage(unread, undefined, ignoredNote(settings, ignoredPaths.length, !!incremental));
    await postCheckRun(
      repoFullName, commitSha, [], priorOpen, installationId, coverage, settings.blockOn,
    ).catch((err: Error) => console.error("[worker] check run failed:", err.message));
  } else {
    releaseCheck({prNumber, commitSha}, repoFullName, installationId, org, "ignored_paths");
  }
  return true;
}

function saveUnread(scanId: string, paths: string[]): Promise<void> {
  return saveUnreadPaths(scanId, paths).catch((err: Error) =>
    console.error("[worker] saveUnreadPaths failed:", err.message),
  );
}

async function readWithAI(data: ScanJobData, diff: string): Promise<AIAnalysisResult> {
  const {scanId, repoId, repoFullName, branch, installationId, context, omittedPaths} = data;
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
  }, { classification, omittedPaths });

  recordAiUsage({
    surface: "pr_scan",
    model: result.model_name ?? "",
    tokensIn: result.tokens_in ?? 0,
    tokensOut: result.tokens_out ?? 0,
    scanId,
    repoId,
  }).catch((err: Error) => console.error("[worker] recordAiUsage(pr_scan) failed:", err.message));
  return result;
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
    const scanLimit = scanLimitFor(org);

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

    const settings = await getScanSettings({id: repoId});
    const split = settings.ignoredPaths.length
      ? splitIgnored(data.diff, (path) => isIgnoredPath(settings, path))
      : {kept: data.diff, ignored: "", ignoredPaths: [], ignoredWithRemovals: []};
    const diff = split.kept;
    const ignoredSecrets = findSecrets(split.ignored);
    const secretsOnly = split.ignoredPaths.length > 0 && !hasScannableContent(diff);

    if (secretsOnly && quotaAlreadyClaimed && org && !(await getScanRefundState(scanId)).creditRefunded) {
      await markScanCreditRefunded(scanId);
      await releaseClaimedScanSlot(org, "worker");
    }
    if (secretsOnly && !ignoredSecrets.length) {
      if (await answerIgnoredOnly(data, org, settings, split.ignoredPaths)) return;
    }

    // Callers that claimed atomically (rescan, issue_comment) set quotaAlreadyClaimed.
    if (!quotaAlreadyClaimed && !secretsOnly) {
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
        const mayRepeat =
          prNumber != null && !data.requestedByUser && !data.omittedPaths?.length && !ignoredSecrets.length;
        if (
          mayRepeat &&
          (await answerFromEarlierScans({...data, diff, prNumber}, isPro, settings, split.ignoredPaths))
        ) {
          return;
        }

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
        void warnIfQuotaLow(org.id, scanLimit, org.plan ?? "free");
      }
    }

    if (prNumber != null && commitSha && isPro) {
      await withTimeout(
        postCheckProgress(repoFullName, commitSha, installationId, "scanning"), 10_000, "postCheckProgress",
      ).catch((err: Error) => console.error("[worker] postCheckProgress failed:", err.message));
    }

    const result: AIAnalysisResult = secretsOnly
      ? { summary: SECRETS_ONLY_SUMMARY, issues: [], paths_read: [], paths_unread: data.omittedPaths ?? [] }
      : await readWithAI(data, diff);
    const { summary, tokens_in, tokens_out, model_name } = result;

    // A `synchronize` scan reads only the incremental diff, usually a slice of the PR,
    // and a large PR may not be read in full.
    const examinedPaths = [
      ...(result.paths_read ?? extractScannablePaths(diff)),
      // Only a secret can be open in an ignored file. Part of the file without it proves nothing.
      ...(data.incremental ? split.ignoredWithRemovals : split.ignoredPaths),
    ];
    const unreadNow = result.paths_unread ?? [];

    let openLoaded = true;
    const [previousComment, priorOpen, unreadBefore] = await Promise.all([
      prNumber != null ? getPreviousPRCommentId(repoId, prNumber) : Promise.resolve(null),
      prNumber != null
        ? getOpenPRFindings(repoId, prNumber, scanId)
            .then((open) => withoutIgnored(settings, open))
            .catch((err: Error) => {
              console.error("[findings] getOpenPRFindings failed:", err.message);
              openLoaded = false;
              return [] as Finding[];
            })
        : Promise.resolve([] as Finding[]),
      // One hunk of a file doesn't make up for the rest of it, so only a full diff clears these.
      prNumber != null && data.incremental
        ? getUnreadPaths(repoId, prNumber, scanId).then((paths) => stillUnread(settings, paths))
        : Promise.resolve([] as string[]),
    ]);
    const unread = [...new Set([...unreadBefore, ...unreadNow])];
    const coverage = prCoverage(
      unread, result.coverage, ignoredNote(settings, split.ignoredPaths.length, !!data.incremental),
    );

    // Secrets are still pattern-matched in unread files, whose open findings carry over below:
    // don't list those again.
    const unreadFiles = new Set(unreadNow);
    const issues = [...result.issues, ...ignoredSecrets].filter(
      (issue) =>
        !unreadFiles.has(issue.file_path) || !priorOpen.some((prior) => isSameIssue(issue, prior)),
    );
    const saved = issues.length > 0 ? await saveFindings(scanId, issues) : [];

    // An issue already dismissed elsewhere stays off this PR too.
    const findings = saved.filter((f) => !f.is_false_positive);

    // Findings in code this scan didn't re-read carry forward rather than vanish.
    const examined = new Set(examinedPaths);
    const reportedNow = new Set(findings.map((f) => f.file_path));
    const inExamined = priorOpen.filter((f) => examined.has(f.file_path));
    const stillOpen = data.incremental
      ? await findUnreadIssues({
          diff: data.diff,
          open: inExamined,
          reported: saved,
          contextShown: !result.coverage?.truncated,
          readFile: (path) =>
            withTimeout(
              commitSha
                ? getFileAt(repoFullName, path, commitSha, installationId)
                : Promise.reject(new Error("no commit to read from")),
              15_000,
              "getFileAt",
            ),
        }).catch((err: Error) => {
          console.error("[findings] findUnreadIssues failed:", err.message);
          return inExamined;
        })
      : [];
    const carried = priorOpen.filter((f) =>
      examined.has(f.file_path)
        ? stillOpen.includes(f)
        : !reportedNow.has(f.file_path) || unreadFiles.has(f.file_path),
    );

    if (carried.length) {
      console.log(
        `[worker] Scan ${scanId} carrying ${carried.length} open finding(s) in code it did not re-read: ${[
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
      protectRepo(repoFullName, installationId).catch((err: Error) =>
        console.error("[worker] lazy branch protection setup failed:", err.message),
      );
      postCheckRun(
        repoFullName, commitSha, findings, carried, installationId, coverage, settings.blockOn,
      ).catch((err: Error) =>
        console.error("[worker] check run failed:", err.message),
      );
    }

    if (unread.length) await saveUnread(scanId, unread);
    const completed = await updateScanStatus(scanId, findings, Date.now() - startedAt, "complete", {
      tokensIn: tokens_in ?? 0,
      tokensOut: tokens_out ?? 0,
      modelName: model_name,
      // Part of a file clears nothing unless we know what was open in it.
      examinedPaths: data.incremental && !openLoaded ? [] : examinedPaths,
      ...(stillOpen.length ? {stillOpen: stillOpen.flatMap((f) => f.id ?? [])} : {}),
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
