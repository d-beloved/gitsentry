import { getDiff, getIncrementalDiff, getMergeBase, getPullRequest, postBotPRSkipComment, postSyncSkipComment, postSubscriptionPausedComment, postCheckRun, postSkippedCheckRun, postIncompleteCheckRun, postCheckProgress, hasRequiredCheck, type SkippedScanReason } from "../lib/github";
import { saveScan, updateScanStatus, getOrgByInstallationId, scanExistsForCommit, getLastPRScanResult, getOpenPRFindings, getUnreadPaths, getScanSettings, getPreviousPRCommentId, updateScanCommentId, getRepoIdByFullName, claimWebhookKey, releaseWebhookKey } from "../db/queries";
import { parseDiffStats, fitJobDiff, hasScannableContent } from "../lib/differ";
import { keepOwnChanges } from "../lib/ownChanges";
import { isDependencyBot, isReleaseAutomationPR } from "../lib/botDetection";
import { dispatchScan } from "../lib/queue";
import { deferScan, settleSeconds } from "../lib/settle";
import { isLapsedSubscription } from "../lib/entitlement";
import { ignoredNote, prCoverage, stillUnread } from "../lib/prComment";
import { matchesSkipLabel, skipRuleFor, withoutIgnored } from "../lib/repoSettings";

// Starter: skip a synchronize re-scan below this many added lines if the last scan was clean.
const STARTER_CLEAN_RESCAN_THRESHOLD = 25;

// Early returns create no scan row, so resolve any required check here or the
// PR waits forever. Gated on hasRequiredCheck so we never invent a check.
function releaseCheck(
  repoFullName: string,
  headSha: string,
  installationId: number,
  reason: SkippedScanReason,
  /** `undefined` = not fetched yet; `null` = no org record exists. */
  org: Org | undefined,
): void {
  void (async () => {
    try {
      const resolved = org === undefined ? await getOrgByInstallationId(installationId) : org;
      if (!hasRequiredCheck(resolved)) return;
      await postSkippedCheckRun(repoFullName, headSha, installationId, reason);
    } catch (err) {
      console.error(`[PR] postSkippedCheckRun(${reason}) failed:`, (err as Error).message);
    }
  })();
}

type Org = Awaited<ReturnType<typeof getOrgByInstallationId>>;

/** Everything needed to scan one PR commit. Plain data, so it can wait in a queue. */
export interface PRScanInput {
  installationId: number;
  repo: {
    githubId: number;
    fullName: string;
    isPrivate: boolean;
    owner: {githubId: number; login: string; avatarUrl: string | null};
  };
  prNumber: number;
  headSha: string;
  headRef: string;
  author: string;
  /** The PR may already have a result, so scan from the last commit that has one. */
  isUpdate: boolean;
}

export function commitKeyFor(repoGithubId: number, headSha: string): string {
  return `pr-commit:${repoGithubId}:${headSha}`;
}

// A throw before the scan row exists would leave the required check pending forever.
function failCheck(
  repoFullName: string,
  headSha: string,
  installationId: number,
  org: Org | undefined,
): void {
  void (async () => {
    try {
      const resolved = org === undefined ? await getOrgByInstallationId(installationId) : org;
      if (!hasRequiredCheck(resolved)) return;
      await postIncompleteCheckRun(repoFullName, headSha, installationId, false);
    } catch (err) {
      console.error("[PR] postIncompleteCheckRun failed:", (err as Error).message);
    }
  })();
}

/** Shows the check as waiting on Pro, where merging needs it. Awaited, so it can't land after the result. */
async function showWaiting(input: PRScanInput, org: Org | undefined, stage: "settling" | "starting"): Promise<void> {
  try {
    const resolved = org === undefined ? await getOrgByInstallationId(input.installationId) : org;
    if (resolved?.plan !== "pro" || !hasRequiredCheck(resolved)) return;
    await postCheckProgress(input.repo.fullName, input.headSha, input.installationId, stage);
  } catch (err) {
    console.error("[PR] postCheckProgress failed:", (err as Error).message);
  }
}

const SCAN_ACTIONS = ["opened", "synchronize", "reopened", "ready_for_review"];

/** A new target branch or a removed label can end a skip set in the repo's settings. */
async function mayEndSkip(action: string, payload: Record<string, unknown>): Promise<boolean> {
  const newTarget = action === "edited" && !!(payload.changes as {base?: unknown} | undefined)?.base;
  const label = action === "unlabeled" ? (payload.label as {name?: string} | undefined)?.name : undefined;
  if (!newTarget && !label) return false;

  const repo = payload.repository as {id: number};
  const settings = await getScanSettings({githubId: repo.id});
  if (label) return matchesSkipLabel(settings, label);
  return settings.skipTargetBranches.length > 0;
}

export async function handlePR(payload: Record<string, unknown>): Promise<void> {
  const action = payload.action as string;
  const pr = payload.pull_request as Record<string, unknown>;
  const repo = payload.repository as Record<string, unknown>;
  const installation = payload.installation as Record<string, unknown> | undefined;

  if (!SCAN_ACTIONS.includes(action) && !(await mayEndSkip(action, payload))) return;

  // No check is posted: a draft can't merge, and a neutral one would let it merge before the
  // scan that starts when it is marked ready.
  if (pr.draft) {
    console.log(`[PR] Skipping draft ${repo.full_name}#${pr.number} until it is ready for review`);
    return;
  }

  const installationId = installation?.id as number | undefined;
  if (!installationId) {
    console.warn("[PR] Missing installation.id — is this a GitHub App webhook?");
    return;
  }

  const prUser = pr.user as Record<string, unknown>;
  const prHead = pr.head as Record<string, unknown>;
  const repoOwner = repo.owner as Record<string, unknown>;
  const prLogin = prUser.login as string | undefined;
  const isBot = (prUser.type as string | undefined)?.toLowerCase() === "bot";

  const needsOrg = !!(repo.private) || action === "synchronize" || isBot;

  const [org, alreadyScanned] = await Promise.all([
    needsOrg ? getOrgByInstallationId(installationId) : Promise.resolve(null),
    scanExistsForCommit(repo.full_name as string, prHead.sha as string),
  ]);

  // The atomic claim closes the race where two deliveries both pass the read above.
  const commitKey = commitKeyFor(repo.id as number, prHead.sha as string);
  if (alreadyScanned || !(await claimWebhookKey(commitKey))) {
    console.log(`[PR] Skipping duplicate delivery for ${repo.full_name} commit ${prHead.sha}`);
    return;
  }

  // Bot skips run after the duplicate guard so a redelivery doesn't post a second check.
  if (isDependencyBot(prLogin)) {
    console.log(
      `[PR] Skipping dependency bot PR ${repo.full_name}#${pr.number} (author: ${prLogin})`,
    );
    releaseCheck(repo.full_name as string, prHead.sha as string, installationId, "dependency_bot", needsOrg ? org : undefined);
    return;
  }

  if (
    isReleaseAutomationPR({
      login: prLogin,
      isBotAuthor: isBot,
      headRef: prHead.ref as string | undefined,
      title: pr.title as string | undefined,
    })
  ) {
    console.log(
      `[PR] Skipping release automation PR ${repo.full_name}#${pr.number} (author: ${prLogin}, branch: ${prHead.ref})`,
    );
    releaseCheck(repo.full_name as string, prHead.sha as string, installationId, "release_automation", needsOrg ? org : undefined);
    return;
  }


  if (repo.private && (!org || org.plan === "free")) {
    // Lapsed orgs get an explicit skipped scan so nothing reads as clean, plus
    // a PR comment on open/reopen.
    const lapsed = isLapsedSubscription(org);
    if (lapsed) {
      let skippedScanId: string | null = null;
      let skippedScanRepoId: string | null = null;
      try {
        const skippedScan = await saveScan({
          repoFullName: repo.full_name as string,
          repoGithubId: repo.id as number,
          repoOwner: {
            githubId: repoOwner.id as number,
            login: repoOwner.login as string,
            avatarUrl: repoOwner.avatar_url as string | null,
          },
          installationId,
          isPrivate: (repo.private as boolean) ?? false,
          triggerType: "pull_request",
          triggerRef: String(pr.number),
          commitSha: prHead.sha as string,
          author: prUser.login as string,
          filesChanged: 0,
          linesAdded: 0,
        });
        skippedScanId = skippedScan.id;
        skippedScanRepoId = skippedScan.repo_id;
        await updateScanStatus(skippedScan.id, [], 0, "skipped", {
          failureReason: "subscription_inactive",
        });
      } catch (err) {
        console.error("[PR] failed to record subscription-paused skip:", (err as Error).message);
      }

      if (action !== "synchronize") {
        (async () => {
          try {
            const existing = skippedScanRepoId
              ? await getPreviousPRCommentId(skippedScanRepoId, pr.number as number)
              : null;
            const commentId = await postSubscriptionPausedComment(
              repo.full_name as string,
              pr.number as number,
              installationId,
              existing?.commentId ?? null,
            );
            if (skippedScanId) await updateScanCommentId(skippedScanId, commentId);
          } catch (err) {
            console.error("[PR] postSubscriptionPausedComment failed:", (err as Error).message);
          }
        })();
      }
    }
    console.log(`[PR] Skipping private repo ${repo.full_name} — free/${org?.subscription_status ?? "no-sub"} plan`);
    releaseCheck(repo.full_name as string, prHead.sha as string, installationId, "subscription_inactive", org);
    return;
  }

  if (action === "synchronize" && (!org || org.plan === "free")) {
    console.log(`[PR] Skipping synchronize for ${repo.full_name} — ${org?.plan ?? "free"} plan`);
    releaseCheck(repo.full_name as string, prHead.sha as string, installationId, "subscription_inactive", org);
    return;
  }

  if (isBot && (!org || org.plan === "free")) {
    if (action === "opened") {
      postBotPRSkipComment(
        repo.full_name as string,
        pr.number as number,
        prUser.login as string,
        installationId,
      ).catch((err: Error) => console.error("[PR] postBotPRSkipComment failed:", err.message));
    }
    console.log(`[PR] Skipping bot PR ${repo.full_name}#${pr.number} — free plan`);
    releaseCheck(repo.full_name as string, prHead.sha as string, installationId, "subscription_inactive", org);
    return;
  }

  const input: PRScanInput = {
    installationId,
    repo: {
      githubId: repo.id as number,
      fullName: repo.full_name as string,
      isPrivate: (repo.private as boolean) ?? false,
      owner: {
        githubId: repoOwner.id as number,
        login: repoOwner.login as string,
        avatarUrl: repoOwner.avatar_url as string | null,
      },
    },
    prNumber: pr.number as number,
    headSha: prHead.sha as string,
    headRef: prHead.ref as string,
    author: prUser.login as string,
    isUpdate: action !== "opened" && action !== "reopened",
  };

  const known = needsOrg ? org : undefined;
  const skip = skipRuleFor(await getScanSettings({githubId: input.repo.githubId}), {
    targetBranch: (pr.base as {ref: string}).ref,
    labels: ((pr.labels as Array<{name: string}> | undefined) ?? []).map((l) => l.name),
  });
  if (skip) {
    console.log(`[PR] Skipping ${input.repo.fullName}#${input.prNumber} — repo settings (${skip})`);
    // Freed so the same commit can still be scanned if the PR stops matching.
    await releaseWebhookKey(commitKey);
    // Issues already found here still hold the check: adding a label must not clear them.
    const held = await reportStillOpen(input, known).catch((err: Error) => {
      console.error("[PR] reportStillOpen failed:", err.message);
      return false;
    });
    if (!held) releaseCheck(input.repo.fullName, input.headSha, installationId, skip, known);
    return;
  }

  // More pushes often follow within seconds; wait for the last one and scan them together.
  const mayHold = action === "synchronize";
  await showWaiting(input, known, mayHold && settleSeconds() > 0 ? "settling" : "starting");
  if (mayHold && (await deferScan(input))) return;

  try {
    await startPRScan(input, known);
  } catch (err) {
    await abandonPRScan(input, known);
    throw err;
  }
}

/** Resolves the check and frees the commit, so a redelivery can retry. */
export async function abandonPRScan(input: PRScanInput, org?: Org): Promise<void> {
  failCheck(input.repo.fullName, input.headSha, input.installationId, org);
  await releaseWebhookKey(commitKeyFor(input.repo.githubId, input.headSha));
}

interface PRChanges {
  diff: string;
  /** The diff is only part of the PR. */
  incremental: boolean;
  /** The push only merged the base branch in, so there is nothing new to scan. */
  baseOnly?: boolean;
}

/** The PR's own changes since `sinceSha`, or null when that commit is no longer in its history. */
async function getChangesSince(input: PRScanInput, sinceSha: string): Promise<PRChanges | null> {
  const {repo: {fullName}, prNumber, headSha, installationId} = input;
  const mergeBase = (a: string, b: string) => getMergeBase(fullName, a, b, installationId);
  const compare = (a: string, b: string) => getIncrementalDiff(fullName, a, b, installationId);

  const [common, {baseSha}] = await Promise.all([
    mergeBase(sinceSha, headSha),
    getPullRequest(fullName, prNumber, installationId),
  ]);
  if (common !== sinceSha) return null;

  const [baseBefore, baseNow] = await Promise.all([mergeBase(baseSha, sinceSha), mergeBase(baseSha, headSha)]);
  if (baseBefore === baseNow) return {diff: await compare(sinceSha, headSha), incremental: true};

  const [sinceLast, before, now] = await Promise.all([
    compare(sinceSha, headSha),
    compare(baseBefore, sinceSha),
    compare(baseNow, headSha),
  ]);
  const diff = keepOwnChanges(sinceLast, before, now);
  return {diff, incremental: true, baseOnly: !diff};
}

/** The changes to scan. Falls back to the whole PR when what is new can't be worked out. */
async function getPRChanges(input: PRScanInput, sinceSha: string | null | undefined): Promise<PRChanges> {
  const {repo, prNumber, installationId} = input;
  if (sinceSha) {
    try {
      const changes = await getChangesSince(input, sinceSha);
      if (changes) return changes;
      console.log(`[PR] History of ${repo.fullName}#${prNumber} was rewritten — scanning the whole PR`);
    } catch (err) {
      console.warn(`[PR] Incremental diff failed for ${repo.fullName}#${prNumber}:`, (err as Error).message);
    }
  }
  return {diff: await getDiff(repo.fullName, prNumber, installationId), incremental: false};
}

/** Posts what we already know about a PR as this commit's check. */
export async function postStoredResult(
  target: {fullName: string; headSha: string; installationId: number; repoId: string; prNumber: number},
  onlyIfOpen = false,
): Promise<boolean> {
  const {fullName, headSha, installationId, repoId, prNumber} = target;
  const [found, savedUnread, settings] = await Promise.all([
    getOpenPRFindings(repoId, prNumber),
    getUnreadPaths(repoId, prNumber),
    getScanSettings({id: repoId}),
  ]);
  const open = withoutIgnored(settings, found);
  const unread = stillUnread(settings, savedUnread);
  if (onlyIfOpen && !open.length && !unread.length) return false;

  const coverage = prCoverage(unread, undefined, ignoredNote(settings));
  await postCheckRun(fullName, headSha, [], open, installationId, coverage, settings.blockOn);
  return true;
}

/** A push with nothing to scan must not clear issues, or unread files, left from earlier ones. */
async function reportStillOpen(input: PRScanInput, org: Org | undefined, onlyIfOpen = true): Promise<boolean> {
  const {repo, prNumber, headSha, installationId} = input;
  const resolved = org === undefined ? await getOrgByInstallationId(installationId) : org;
  if (!hasRequiredCheck(resolved) || isLapsedSubscription(resolved)) return false;

  const repoId = await getRepoIdByFullName(repo.fullName);
  if (!repoId) return false;
  return postStoredResult({fullName: repo.fullName, headSha, installationId, repoId, prNumber}, onlyIfOpen);
}

/** `org` undefined = not fetched yet. */
export async function startPRScan(input: PRScanInput, org?: Org): Promise<void> {
  const {repo, prNumber, headSha, headRef, author, installationId, isUpdate} = input;
  if (isUpdate && org === undefined) org = await getOrgByInstallationId(installationId);

  // From the last commit with a result, not the last push: pushes in between may never have been scanned.
  const lastScan = isUpdate ? await getLastPRScanResult(repo.githubId, prNumber) : null;
  const {diff, incremental, baseOnly} = await getPRChanges(input, lastScan?.commitSha);

  // The PR's own code is as it was last scanned, so that result still stands, clean or not.
  if (baseOnly) {
    console.log(`[PR] Skipping ${repo.fullName}#${prNumber} — the push only merged the base branch in`);
    if (await reportStillOpen(input, org, false)) return;
    releaseCheck(repo.fullName, headSha, installationId, "no_scannable_changes", org);
    return;
  }

  if (isUpdate && org?.plan === "starter" && lastScan?.findingsCount === 0) {
    const {linesAdded} = parseDiffStats(diff);
    if (linesAdded < STARTER_CLEAN_RESCAN_THRESHOLD) {
      console.log(
        `[PR] Skipping small clean-PR update for ${repo.fullName}#${prNumber} — starter plan, ${linesAdded} lines added, last scan clean`,
      );
      (async () => {
        try {
          const repoId = await getRepoIdByFullName(repo.fullName);
          const existing = repoId ? await getPreviousPRCommentId(repoId, prNumber) : null;
          await postSyncSkipComment(
            repo.fullName,
            prNumber,
            linesAdded,
            installationId,
            existing?.commentId ?? null,
          );
        } catch (err) {
          console.error("[PR] postSyncSkipComment failed:", (err as Error).message);
        }
      })();
      return;
    }
  }

  // Empty scanner input invites hallucinated findings.
  if (!diff || diff.length < 10 || !hasScannableContent(diff)) {
    console.log(
      `[PR] Skipping ${repo.fullName}#${prNumber} — no scannable code (empty or dependency/generated-only diff)`,
    );
    if (await reportStillOpen(input, org)) return;
    releaseCheck(repo.fullName, headSha, installationId, "no_scannable_changes", org);
    return;
  }

  const { filesChanged, linesAdded } = parseDiffStats(diff);

  const scan = await saveScan({
    repoFullName: repo.fullName,
    repoGithubId: repo.githubId,
    repoOwner: repo.owner,
    installationId,
    isPrivate: repo.isPrivate,
    triggerType: "pull_request",
    triggerRef: String(prNumber),
    commitSha: headSha,
    author,
    filesChanged,
    linesAdded,
  });

  const jobData = {
    scanId: scan.id,
    repoId: scan.repo_id,
    repoFullName: repo.fullName,
    ...fitJobDiff(diff),
    incremental,
    context: {
      repo: repo.fullName,
      branch: headRef,
      triggerType: "pull_request" as const,
      author,
    },
    installationId,
    prNumber,
    commitSha: headSha,
    branch: headRef,
    triggerType: "pull_request",
  };

  dispatchScan(jobData, `PR ${repo.fullName}#${prNumber}`);
}
