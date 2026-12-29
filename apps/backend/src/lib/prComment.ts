import {codeSpan, postPRReview} from "./github";
import {
  getFindingRefs,
  getLatestPRCommentScan,
  getOpenPRFindings,
  getScanSettings,
  getUnreadPaths,
  type PRCommentTarget,
} from "../db/queries";
import {isIgnoredPath, withoutIgnored, type RepoScanSettings} from "./repoSettings";
import type {Finding, ScanCoverage} from "../../../../packages/scanner-contract/types";

function refLabel(ref: {trigger_type: string; trigger_ref: string}): string {
  if (ref.trigger_type === "pull_request") return `PR #${ref.trigger_ref}`;
  if (ref.trigger_type === "push_main") return "main";
  return codeSpan(ref.trigger_ref);
}

/** duplicate_of id → the other PR (or main) where that issue is already written up. */
export async function trackedElsewhere(findings: Finding[], prNumber: number): Promise<Map<string, string>> {
  const ids = [...new Set(findings.map((f) => f.duplicate_of).filter((id): id is string => !!id))];
  const refs = await getFindingRefs(ids);
  const out = new Map<string, string>();
  for (const [id, ref] of refs) {
    const isThisPR = ref.trigger_type === "pull_request" && ref.trigger_ref === String(prNumber);
    if (!isThisPR) out.set(id, refLabel(ref));
  }
  return out;
}

/** Coverage as it stands for the whole PR: this scan's, plus files still unread from earlier pushes. */
export function prCoverage(
  unreadPaths: string[],
  scan?: ScanCoverage,
  ignored?: ScanCoverage["ignored"],
): ScanCoverage | undefined {
  if (!unreadPaths.length && !scan && !ignored) return undefined;
  const base = {filesTotal: unreadPaths.length, filesScanned: 0, truncated: false, ...scan, unreadPaths, ignored};
  return unreadPaths.length ? {...base, truncated: true} : base;
}

/** Files left unread by earlier pushes, minus any the team has since chosen to ignore. */
export function stillUnread(settings: RepoScanSettings, paths: string[]): string[] {
  return paths.filter((p) => !isIgnoredPath(settings, p));
}

/** What to say about ignore rules. A push with no ignored files says nothing of the rest of the PR. */
export function ignoredNote(
  settings: RepoScanSettings,
  count = 0,
  latestPushOnly = true,
): ScanCoverage["ignored"] {
  if (count) return {count, latestPushOnly};
  return latestPushOnly && settings.ignoredPaths.length ? {count: null} : undefined;
}

export const REFRESH_SUMMARY = "Updated after findings were resolved or dismissed on the dashboard.";

/**
 * Rewrites the PR's comment from the findings still open on it. Leaves a comment owned by a
 * skipped or in-flight scan alone: that one is an upgrade/paused notice or about to be replaced.
 */
export async function refreshPRComment(target: PRCommentTarget): Promise<boolean> {
  const current = await getLatestPRCommentScan(target.repoId, target.prNumber);
  if (!current?.answered) return false;

  const settings = await getScanSettings({id: target.repoId});
  const open = withoutIgnored(settings, await getOpenPRFindings(target.repoId, target.prNumber));
  const trackedIn = await trackedElsewhere(open, target.prNumber);
  const unread = stillUnread(settings, await getUnreadPaths(target.repoId, target.prNumber));

  await postPRReview(
    target.repoFullName,
    target.prNumber,
    open,
    [],
    REFRESH_SUMMARY,
    current.scanId,
    target.installationId,
    current.commentId,
    prCoverage(unread, undefined, ignoredNote(settings)),
    trackedIn,
  );
  return true;
}
