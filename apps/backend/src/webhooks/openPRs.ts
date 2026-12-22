import {getInstalledRepos, getScansForCommit, releaseWebhookKey, type InstalledRepoPlan} from "../db/queries";
import {isDependencyBot} from "../lib/botDetection";
import {isLapsedSubscription} from "../lib/entitlement";
import {
  hasCheckRun, hasRequiredCheck, listOpenPRs, postIncompleteCheckRun, postSkippedCheckRun, requiresOurCheck, type OpenPR,
} from "../lib/github";
import {commitKeyFor, handlePR, postStoredResult} from "./pullRequest";

// GitHub sends nothing for PRs that were open before our check became required (install, upgrade,
// newly protected branch), so they would wait for it forever. This finds and answers them.

const MINUTE = 60_000;
const INTERVAL_MS = 10 * MINUTE;
// Leaves recent activity to its own webhook.
const SETTLED_MS = 10 * MINUTE;
// Older PRs are answered without a scan, so a backlog can't use up the monthly quota.
const INACTIVE_MS = 14 * 24 * 60 * MINUTE;

/** Commits already seen with a check, per repo. */
const answered = new Map<string, Set<string>>();

/** What was done for the PR, or null when its scan is still running. */
async function answer(repo: InstalledRepoPlan, pr: OpenPR, now: number): Promise<string | null> {
  const {full_name: fullName, installation_id: installationId} = repo;
  const sha = pr.head.sha;

  if (isLapsedSubscription(repo.org)) {
    await postSkippedCheckRun(fullName, sha, installationId, "subscription_inactive");
    return "subscription inactive";
  }

  // Scanned on a plan without checks, or the check never reached GitHub. Never rescanned by itself.
  const scans = await getScansForCommit(fullName, sha);
  if (scans.some((s) => s.status === "pending")) return null;
  const done = scans.find((s) => s.status === "complete" || s.failure_reason === "already_scanned");
  if (done) {
    // The scan's own PR: another PR can share the commit, and has no findings of its own.
    await postStoredResult({fullName, headSha: sha, installationId, repoId: done.repo_id, prNumber: Number(done.trigger_ref)});
    return "earlier result";
  }
  if (scans.length) {
    if (scans[0].failure_reason === "ignored_paths") await postSkippedCheckRun(fullName, sha, installationId, "ignored_paths");
    else await postIncompleteCheckRun(fullName, sha, installationId, false);
    return `earlier scan ${scans[0].status}`;
  }

  if (now - Date.parse(pr.updated_at) > INACTIVE_MS && !isDependencyBot(pr.user?.login)) {
    await postSkippedCheckRun(fullName, sha, installationId, "inactive_pr");
    return "inactive, not scanned";
  }

  // A plan without checks may have claimed this commit and skipped it.
  await releaseWebhookKey(commitKeyFor(pr.base.repo.id, sha));
  await handlePR({action: "opened", pull_request: pr, repository: pr.base.repo, installation: {id: installationId}});
  return "handled as new";
}

/** The repo's open PRs that are blocked by our check and have none. */
export async function findUnanswered(repo: InstalledRepoPlan, now: number): Promise<OpenPR[]> {
  const {full_name: fullName, installation_id: installationId} = repo;
  const open = await listOpenPRs(fullName, installationId);

  const before = answered.get(repo.id);
  const seen = new Set(open.map((pr) => pr.head.sha).filter((sha) => before?.has(sha)));
  answered.set(repo.id, seen);

  const unknown = open.filter(
    (pr) => !pr.draft && !seen.has(pr.head.sha) && now - Date.parse(pr.updated_at) >= SETTLED_MS,
  );
  const required = new Map<string, boolean>();
  const unanswered: OpenPR[] = [];
  for (const pr of unknown) {
    const branch = pr.base.ref;
    if (!required.has(branch)) required.set(branch, await requiresOurCheck(fullName, branch, installationId));
    if (!required.get(branch)) continue;
    if (await hasCheckRun(fullName, pr.head.sha, installationId)) seen.add(pr.head.sha);
    else unanswered.push(pr);
  }
  return unanswered;
}

/** Answers open PRs that wait for a check we never posted. Returns how many. */
export async function answerOpenPRs(now = Date.now()): Promise<number> {
  let count = 0;
  for (const repo of await getInstalledRepos()) {
    if (!hasRequiredCheck(repo.org)) continue;
    try {
      for (const pr of await findUnanswered(repo, now)) {
        try {
          const result = await answer(repo, pr, now);
          if (!result) continue;
          count++;
          console.log(`[open-prs] ${repo.full_name}#${pr.number} had no check: ${result}`);
        } catch (err) {
          console.error(`[open-prs] ${repo.full_name}#${pr.number} failed:`, (err as Error).message);
        }
      }
    } catch (err) {
      console.error(`[open-prs] ${repo.full_name} failed:`, (err as Error).message);
    }
  }
  return count;
}

/** Every ten minutes. Disable with OPEN_PR_CATCHUP=off. */
export function startOpenPRCatchUp(): NodeJS.Timeout | null {
  if (process.env.OPEN_PR_CATCHUP === "off") {
    console.log("[open-prs] Disabled via OPEN_PR_CATCHUP=off");
    return null;
  }

  let running = false;
  const pass = (): void => {
    if (running) return;
    running = true;
    answerOpenPRs()
      .catch((err: Error) => console.error("[open-prs] pass failed:", err.message))
      .finally(() => {
        running = false;
      });
  };
  pass();
  const timer = setInterval(pass, INTERVAL_MS);
  timer.unref();
  return timer;
}
