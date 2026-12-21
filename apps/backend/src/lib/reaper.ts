import {
  getStrandedScans,
  claimStrandedScan,
  markScanCreditRefunded,
  getOrgByRepoId,
  refundScanSlot,
  purgeWebhookClaims,
  getExpiredRepos,
  getRepoFindingsPage,
  insertTrainingCorpus,
  deleteExpiredRepo,
} from "../db/queries";
import { notifyScanFailure } from "./notifier";
import { hasRequiredCheck, postIncompleteCheckRun } from "./github";
import type { StrandedScanRow, CorpusSourceFinding } from "../db/queries";
import type { OrgWithUsage } from "../db/types";

// Closes out scans accepted but never finished as 'failed' with a refund. It never
// re-runs them: the diff isn't stored and a retry could post a duplicate review.

// Must clear the worst realistic queue wait (concurrency 1), not the worst scan.
const DEFAULT_QUEUE_MINUTES = 60;
// Measured from this attempt's pickup, so it bounds one run, not the retry chain.
const DEFAULT_RUN_MINUTES = 15;
const DEFAULT_INTERVAL_MINUTES = 5;
const BATCH_LIMIT = 50;
// Older repeats are still caught by the scan-exists check.
const CLAIM_RETENTION_DAYS = 7;
const PURGE_BATCH_LIMIT = 20;
const FINDINGS_PAGE_SIZE = 1000;

function envMinutes(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`[reaper] ${name}="${raw}" is not a positive number — using ${fallback}`);
    return fallback;
  }
  return parsed;
}

// Avoids overlapping passes; claimStrandedScan already prevents double refunds.
let inFlight = false;

/** Returns scans this call closed out; ones another instance claimed first aren't counted. */
export async function reapStrandedScans(): Promise<number> {
  const queueMinutes = envMinutes("SCAN_QUEUE_TIMEOUT_MINUTES", DEFAULT_QUEUE_MINUTES);
  const runMinutes = envMinutes("SCAN_STRAND_TIMEOUT_MINUTES", DEFAULT_RUN_MINUTES);
  const now = Date.now();
  const queueCutoff = new Date(now - queueMinutes * 60_000).toISOString();
  const runCutoff = new Date(now - runMinutes * 60_000).toISOString();

  const stranded = await getStrandedScans(queueCutoff, runCutoff, BATCH_LIMIT);
  if (stranded.length === 0) return 0;

  console.warn(
    `[reaper] Found ${stranded.length} stranded scan(s) — never picked up after ${queueMinutes}m, or running over ${runMinutes}m`,
  );

  let reaped = 0;
  const minutesSince = (iso: string): number =>
    Math.round((Date.now() - new Date(iso).getTime()) / 60_000);

  for (const scan of stranded) {
    const repoFullName = scan.repos?.full_name ?? scan.repo_id;
    const ageMinutes = minutesSince(scan.created_at);
    const detail = scan.started_at
      ? `Stranded: picked up ${minutesSince(scan.started_at)}m ago and never finished — the worker died mid-run.`
      : `Stranded: still 'pending' ${ageMinutes}m after creation and never picked up — the queued job was dropped.`;

    try {
      const won = await claimStrandedScan(scan.id, detail);
      if (!won) continue;

      reaped++;

      const org = await getOrgByRepoId(scan.repo_id).catch(() => null);

      // Mirrors the worker's catch block.
      let creditRefunded = false;
      if (scan.quota_claimed && !scan.credit_refunded) {
        if (org) {
          await refundScanSlot(
            org.id, org.plan ?? "free", org.scan_month ?? null,
            !!org.paddle_subscription_id,
          ).catch(() => {});
          await markScanCreditRefunded(scan.id);
          creditRefunded = true;
        }
      }

      closeOutCheckRun(scan, org, creditRefunded);

      console.warn(
        `[reaper] Reaped scan ${scan.id} (${repoFullName}, ${ageMinutes}m old)` +
          `${creditRefunded ? " — credit refunded" : ""}`,
      );

      if (creditRefunded) {
        notifyScanFailure(scan.repo_id, repoFullName, "pipeline_error", true, scan.id).catch(
          (e: Error) => console.error("[reaper] notifyScanFailure failed:", e.message),
        );
      }
    } catch (err) {
      // One bad row must not stop the rest of the batch.
      console.error(`[reaper] Failed to reap scan ${scan.id}:`, (err as Error).message);
    }
  }

  return reaped;
}

// Unblocks a Pro PR waiting on our required check. Gated like the worker's
// postCheckRun so we never invent a check run elsewhere; fire-and-forget.
function closeOutCheckRun(
  scan: StrandedScanRow,
  org: OrgWithUsage | null,
  creditRefunded: boolean,
): void {
  const isPro = hasRequiredCheck(org);
  const installationId = scan.repos?.installation_id;
  const repoFullName = scan.repos?.full_name;

  if (
    !isPro ||
    !installationId ||
    !repoFullName ||
    scan.trigger_type !== "pull_request" ||
    !scan.commit_sha
  ) {
    return;
  }

  postIncompleteCheckRun(repoFullName, scan.commit_sha, installationId, creditRefunded)
    .then(() =>
      console.warn(
        `[reaper] Closed out check run for ${repoFullName}#${scan.trigger_ref} @ ${scan.commit_sha.slice(0, 7)}`,
      ),
    )
    .catch((err: Error) =>
      console.error(`[reaper] postIncompleteCheckRun failed for scan ${scan.id}:`, err.message),
    );
}

/** Disable with SCAN_REAPER=off. */
export function startReaper(): NodeJS.Timeout | null {
  if (process.env.SCAN_REAPER === "off") {
    console.log("[reaper] Disabled via SCAN_REAPER=off");
    return null;
  }

  const intervalMinutes = envMinutes("SCAN_REAPER_INTERVAL_MINUTES", DEFAULT_INTERVAL_MINUTES);
  const queueMinutes = envMinutes("SCAN_QUEUE_TIMEOUT_MINUTES", DEFAULT_QUEUE_MINUTES);
  const runMinutes = envMinutes("SCAN_STRAND_TIMEOUT_MINUTES", DEFAULT_RUN_MINUTES);

  const tick = (): void => {
    if (inFlight) return;
    inFlight = true;
    reapStrandedScans()
      .catch((err: Error) => console.error("[reaper] pass failed:", err.message))
      .finally(() => {
        inFlight = false;
      });
  };

  const timer = setInterval(tick, intervalMinutes * 60_000);
  timer.unref();

  console.log(
    `[reaper] Started — every ${intervalMinutes}m, reaping scans never picked up after ${queueMinutes}m or running over ${runMinutes}m`,
  );

  return timer;
}

/** Runs even with the reaper off, so the claims table can't grow without bound. */
export function startClaimPurge(): NodeJS.Timeout {
  const purge = (): void => {
    purgeWebhookClaims(CLAIM_RETENTION_DAYS).catch((err: Error) =>
      console.error("[reaper] claim purge failed:", err.message));
  };
  purge();
  const timer = setInterval(purge, 60 * 60_000);
  timer.unref();
  return timer;
}

// Keeps severity, category and wording only: no repo, path, code or author.
export function toCorpusRow(f: CorpusSourceFinding): Record<string, unknown> {
  return {
    severity: f.severity,
    category: f.category,
    description: f.description,
    fix_suggestion: f.fix_suggestion,
    is_false_positive: f.is_false_positive ?? false,
    language_hint: f.file_path?.split(".").pop()?.toLowerCase() ?? null,
  };
}

/** Archives anonymized findings of repos past purge_after, then deletes them. Returns repos deleted. */
export async function purgeExpiredRepos(): Promise<number> {
  const expired = await getExpiredRepos(PURGE_BATCH_LIMIT);
  let purged = 0;

  for (const repo of expired) {
    try {
      const rows: Record<string, unknown>[] = [];
      for (let from = 0; ; from += FINDINGS_PAGE_SIZE) {
        const page = await getRepoFindingsPage(repo.id, from, FINDINGS_PAGE_SIZE);
        rows.push(...page.map(toCorpusRow));
        if (page.length < FINDINGS_PAGE_SIZE) break;
      }
      // A failed archive throws, so the repo is kept and retried next pass.
      await insertTrainingCorpus(rows);

      if (await deleteExpiredRepo(repo.id)) {
        purged++;
        console.log(`[purge] Deleted ${repo.full_name} (${repo.id}), archived ${rows.length} anonymized findings`);
      }
    } catch (err) {
      console.error(`[purge] Failed to purge repo ${repo.id}:`, (err as Error).message);
    }
  }

  return purged;
}

/** Hourly. Disable with REPO_PURGE=off. */
export function startRepoPurge(): NodeJS.Timeout | null {
  if (process.env.REPO_PURGE === "off") {
    console.log("[purge] Disabled via REPO_PURGE=off");
    return null;
  }

  let running = false;
  const purge = (): void => {
    if (running) return;
    running = true;
    purgeExpiredRepos()
      .catch((err: Error) => console.error("[purge] pass failed:", err.message))
      .finally(() => {
        running = false;
      });
  };
  purge();
  const timer = setInterval(purge, 60 * 60_000);
  timer.unref();
  return timer;
}
