import {warnIfQuotaLow} from "../lib/quotaAlert";
import {getDiff, getInstallationOctokit} from "../lib/github";
import {
  saveScan,
  getOrgByInstallationId,
  tryClaimScan,
  markScanQuotaClaimed,
} from "../db/queries";
import {parseDiffStats, fitJobDiff} from "../lib/differ";
import {dispatchScan} from "../lib/queue";
import {manualScanBlockReason, releaseClaimedScanSlot} from "../lib/entitlement";

const SCAN_LIMITS: Record<string, number> = {free: 10, starter: 50, pro: 500};

export async function handleIssueComment(
  payload: Record<string, unknown>,
): Promise<void> {
  if ((payload.action as string) !== "created") return;

  const comment = payload.comment as Record<string, unknown>;
  const issue = payload.issue as Record<string, unknown>;
  const repo = payload.repository as Record<string, unknown>;
  const installation = payload.installation as Record<string, unknown> | undefined;

  // Plain issues have no pull_request field.
  if (!issue.pull_request) return;

  const body = (comment.body as string | undefined)?.trim() ?? "";
  const normalizedBody = body.toLowerCase();
  if (normalizedBody !== "/gitsentry rescan" && normalizedBody !== "/gitsentry scan") return;

  const association = comment.author_association as string;
  if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(association)) return;

  const installationId = installation?.id as number | undefined;
  if (!installationId) return;

  const prNumber = issue.number as number;
  const repoFullName = repo.full_name as string;
  const sender = (payload.sender as Record<string, unknown>).login as string;
  const octokit = await getInstallationOctokit(installationId);
  const [owner, repoName] = repoFullName.split("/");

  const {data: pr} = await octokit.request(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    {owner, repo: repoName, pull_number: prNumber},
  );

  const commitSha = pr.head.sha;
  const prRef = pr.head.ref;
  const prAuthor = pr.user?.login ?? null;
  const isPrivate = (repo.private as boolean) ?? false;

  const org = await getOrgByInstallationId(installationId);
  const plan = org?.plan ?? "free";

  // Must gate here: with quotaAlreadyClaimed the worker skips its lapse check.
  const blocked = manualScanBlockReason(org, isPrivate);
  if (blocked) {
    await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      {
        owner,
        repo: repoName,
        issue_number: prNumber,
        body: [
          `> ${normalizedBody}`,
          "",
          blocked === "subscription_inactive"
            ? `@${sender} — scan not started. Your subscription is inactive; [reactivate it](${process.env.PRODUCT_URL}/dashboard/billing) to resume scanning.`
            : `@${sender} — scan not started. Private repositories need a paid plan; [upgrade](${process.env.PRODUCT_URL}/dashboard/billing) to scan this one.`,
          "",
          `_Powered by [Gitsentry.dev](${process.env.PRODUCT_URL})_`,
        ].join("\n"),
      },
    );
    return;
  }

  const scanLimit = SCAN_LIMITS[plan] ?? SCAN_LIMITS.free;
  const claimed = org
    ? await tryClaimScan(
        org.id, scanLimit, plan, org.scan_month ?? null,
        !!org.paddle_subscription_id,
      )
    : false;

  if (!org || !claimed) {
    await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      {
        owner,
        repo: repoName,
        issue_number: prNumber,
        body: [
          `> /gitsentry rescan`,
          "",
          `@${sender} — re-scan not started. You've reached your monthly scan limit (${scanLimit}/month) on the **${plan}** plan.`,
          "",
          plan === "pro"
            ? `Contact support if you need a higher limit.`
            : `[Upgrade to Pro](${process.env.PRODUCT_URL}/dashboard/billing) for 500 scans/month.`,
          "",
          `_Powered by [Gitsentry.dev](${process.env.PRODUCT_URL})_`,
        ].join("\n"),
      },
    );
    return;
  }

  void warnIfQuotaLow(org.id, scanLimit, plan);

  const currentCalMonth = new Date().toISOString().slice(0, 7);
  const scansUsed =
    plan === "free"
      ? (org?.scan_month === currentCalMonth ? (org?.scan_count_month ?? 0) : 0)
      : (org?.scan_count_month ?? 0);
  // Pre-claim snapshot, so "remaining" counts this scan as not yet used.
  const remaining = Math.max(0, scanLimit - scansUsed);

  const quotaLine = `_This scan uses 1 of your ${remaining} remaining scans this month._`;

  const isScanCommand = normalizedBody === "/gitsentry scan";

  // Until a scan row owns the slot, every exit must hand it back.
  let scan: Awaited<ReturnType<typeof saveScan>> | null = null;
  let diff = "";
  let acknowledged = false;
  let diffFetched = false;
  try {
    await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      {
        owner,
        repo: repoName,
        issue_number: prNumber,
        body: [
          `> ${normalizedBody}`,
          "",
          `🔄 **Gitsentry.dev** — ${isScanCommand ? "scan" : "re-scan"} triggered by @${sender}`,
          "",
          `Scanning \`${commitSha.slice(0, 7)}\`… the existing GitSentry security comment on this PR will be updated with new results. This takes 30–60 seconds.`,
          quotaLine,
          "",
          `_Powered by [Gitsentry.dev](${process.env.PRODUCT_URL})_`,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    );
    acknowledged = true;

    diff = await getDiff(repoFullName, prNumber, installationId);
    diffFetched = true;
    if (diff && diff.length >= 10) {
      const {filesChanged, linesAdded} = parseDiffStats(diff);
      scan = await saveScan({
        repoFullName,
        repoGithubId: repo.id as number,
        repoOwner: {
          githubId: (repo.owner as Record<string, unknown>).id as number,
          login: (repo.owner as Record<string, unknown>).login as string,
          avatarUrl: (repo.owner as Record<string, unknown>).avatar_url as string | null,
        },
        installationId,
        isPrivate,
        triggerType: "pull_request",
        triggerRef: String(prNumber),
        commitSha,
        author: prAuthor,
        filesChanged,
        linesAdded,
      });
    }
  } finally {
    if (!scan) {
      await releaseClaimedScanSlot(org, "issue_comment");
      // Without this the "Scanning…" comment would promise results that never come.
      if (acknowledged) {
        const reason = diffFetched && diff.length < 10
          ? "this PR has no changes to scan."
          : "the scan couldn't be started. Please try again in a minute.";
        await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
          owner,
          repo: repoName,
          issue_number: prNumber,
          body: `⚠️ **Gitsentry.dev** — ${reason} This did not use a scan from your quota.`,
        }).catch((err: Error) => console.error("[issue_comment] follow-up comment failed:", err.message));
      }
    }
  }
  if (!scan) return;
  // Lets the reaper refund the slot if the job is dropped.
  await markScanQuotaClaimed(scan.id);

  const jobData = {
    scanId: scan.id,
    repoId: scan.repo_id,
    repoFullName,
    ...fitJobDiff(diff),
    context: {
      repo: repoFullName,
      branch: prRef,
      triggerType: "pull_request" as const,
      author: prAuthor,
    },
    installationId,
    prNumber,
    commitSha,
    branch: prRef,
    triggerType: "pull_request",
    quotaAlreadyClaimed: true,
  };

  dispatchScan(jobData, `issue_comment ${repoFullName}#${prNumber}`);
}
