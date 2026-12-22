import type Bull from "bull";
import type {PRScanInput} from "../webhooks/pullRequest";
import {releaseWebhookKey, scanExistsForCommit} from "../db/queries";
import {cancelWaitingCheck, getPullRequest} from "./github";
import {createQueue} from "./queue";

const DEFAULT_SETTLE_SECONDS = 120;
const ADD_TIMEOUT_MS = 5_000;

let settleQueue: Bull.Queue<PRScanInput> | null = null;

export function settleSeconds(raw = process.env.PR_SETTLE_SECONDS): number {
  if (!raw?.trim()) return DEFAULT_SETTLE_SECONDS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SETTLE_SECONDS;
}

function closeWaiting(input: PRScanInput, reason: "superseded" | "draft"): Promise<void> {
  return cancelWaitingCheck(input.repo.fullName, input.headSha, input.installationId, reason).catch((err: Error) =>
    console.error("[settle] cancelWaitingCheck failed:", err.message),
  );
}

/** Scans the commit if it is still the PR's latest; a newer push has its own job waiting. */
export async function settlePush(input: PRScanInput): Promise<void> {
  const {repo, prNumber, headSha, installationId} = input;
  const {commitKeyFor, startPRScan} = await import("../webhooks/pullRequest");
  const {headSha: latest, draft} = await getPullRequest(repo.fullName, prNumber, installationId);
  if (latest !== headSha) {
    console.log(`[settle] ${repo.fullName}#${prNumber} ${headSha} superseded by ${latest}`);
    // Never scanned, so a force-push back to this commit must not look like a duplicate.
    await closeWaiting(input, "superseded");
    await releaseWebhookKey(commitKeyFor(repo.githubId, headSha));
    return;
  }
  if (draft) {
    console.log(`[settle] ${repo.fullName}#${prNumber} went back to draft`);
    await closeWaiting(input, "draft");
    await releaseWebhookKey(commitKeyFor(repo.githubId, headSha));
    return;
  }
  // A rescan asked for while this waited has already covered the commit.
  if (await scanExistsForCommit(repo.fullName, headSha)) return;

  await startPRScan(input);
}

export function startSettleQueue(): void {
  const url = process.env.REDIS_URL;
  if (!url || settleQueue) return;
  try {
    const queue = createQueue<PRScanInput>("pr-settle", url);
    queue.on("error", (err) => console.error("[settle] Bull error:", err.message));
    queue.on("failed", (job, err) => {
      console.error(`[settle] Job ${job.id} failed (attempt ${job.attemptsMade}):`, err.message);
      if (job.attemptsMade < (job.opts.attempts ?? 1)) return;
      import("../webhooks/pullRequest")
        .then(({abandonPRScan}) => abandonPRScan(job.data))
        .catch((e: Error) => console.error("[settle] cleanup failed:", e.message));
    });
    queue.process((job) => settlePush(job.data));
    settleQueue = queue;
  } catch (err) {
    console.warn("[settle] Queue unavailable, pushes scan at once:", (err as Error).message);
  }
}

/** Holds a push until the PR goes quiet. False means it couldn't be held and should scan now. */
export async function deferScan(input: PRScanInput): Promise<boolean> {
  const seconds = settleSeconds();
  if (!settleQueue || seconds === 0) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      settleQueue.add(input, {delay: seconds * 1000}),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("queue timeout")), ADD_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (err) {
    console.warn(`[settle] ${input.repo.fullName}#${input.prNumber} not held:`, (err as Error).message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
