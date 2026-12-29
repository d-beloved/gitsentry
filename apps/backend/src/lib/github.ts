import {App} from "@octokit/app";
import {isLowRisk, readingRank} from "./fileRisk";
import {sortBySeverity, countBySeverity} from "./scorer";
import {blocksMerge, type BlockLevel} from "./repoSettings";
import {
  SEVERITY_EMOJI,
  CATEGORY_LABELS,
} from "../../../../packages/scanner-contract/constants";
import type {Finding, ScanCoverage} from "../../../../packages/scanner-contract/types";

let _app: App | undefined;

function getApp(): App {
  if (!_app) {
    const appId = process.env.GITHUB_APP_ID;
    const encodedKey = process.env.GITHUB_APP_PRIVATE_KEY;

    if (!appId || !encodedKey) {
      throw new Error(
        "Missing GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY environment variables.",
      );
    }

    const privateKey = Buffer.from(encodedKey, "base64").toString("utf8");
    _app = new App({appId, privateKey});
  }
  return _app;
}

export async function getInstallationOctokit(installationId: number) {
  return getApp().getInstallationOctokit(installationId);
}

const getOctokit = getInstallationOctokit;

export interface HookDelivery {
  id: string;
  guid: string;
  delivered_at: string;
  status_code: number;
  event: string;
  action: string | null;
}

// Delivery IDs are too long for a JS number and would be rounded, so they are read as text.
async function fetchWithTextIds(url: string, init?: RequestInit): Promise<globalThis.Response> {
  const res = await fetch(url, init);
  const body = (await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"');
  return new Response(body, {status: res.status, statusText: res.statusText, headers: res.headers});
}

/** One page of GitHub's log of webhooks sent to this app, newest first. */
export async function listHookDeliveries(cursor?: string): Promise<{deliveries: HookDelivery[]; next?: string}> {
  const {data, headers} = await getApp().octokit.request("GET /app/hook/deliveries", {
    per_page: 100,
    cursor,
    request: {fetch: fetchWithTextIds},
  });
  const link = headers.link?.split(",").find((l: string) => l.includes('rel="next"'));
  const next = link?.match(/[?&]cursor=([^&>]+)/)?.[1];
  return {deliveries: data as unknown as HookDelivery[], next: next && decodeURIComponent(next)};
}

export async function getHookPayload(deliveryId: string): Promise<Record<string, unknown>> {
  const {data} = await getApp().octokit.request("GET /app/hook/deliveries/{delivery_id}", {
    // Typed as a number, but it only fills in the URL.
    delivery_id: deliveryId as unknown as number,
  });
  return (data.request.payload ?? {}) as Record<string, unknown>;
}

// --- GitHub API calls ---

export async function getDiff(
  repoFullName: string,
  prNumber: number,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  try {
    const response = await octokit.request(
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: prNumber,
        headers: {accept: "application/vnd.github.v3.diff"},
      },
    );
    return response.data as unknown as string;
  } catch (err) {
    // GitHub refuses a PR's diff past 300 files or 20,000 lines, but still compares its commits.
    if ((err as {status?: number}).status !== 406) throw err;
    const pr = await getPullRequest(repoFullName, prNumber, installationId);
    return getIncrementalDiff(repoFullName, pr.baseSha, pr.headSha, installationId);
  }
}

export interface PullRequestState {
  headSha: string;
  baseSha: string;
  draft?: boolean;
}

export async function getPullRequest(
  repoFullName: string,
  prNumber: number,
  installationId: number,
): Promise<PullRequestState> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner,
    repo,
    pull_number: prNumber,
  });
  return {headSha: data.head.sha, baseSha: data.base.sha, draft: !!data.draft};
}

/** The PR as a webhook would send it now. */
export async function getPullRequestPayload(
  repoFullName: string,
  prNumber: number,
  installationId: number,
): Promise<Record<string, unknown>> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner, repo, pull_number: prNumber,
  });
  return data as unknown as Record<string, unknown>;
}

/** An open PR as GitHub lists it: the same shape a webhook sends. */
export interface OpenPR extends Record<string, unknown> {
  number: number;
  draft?: boolean;
  updated_at: string;
  user: {login: string; type: string} | null;
  head: {sha: string; ref: string};
  base: {ref: string; repo: {id: number; full_name: string} & Record<string, unknown>};
}

export async function listOpenPRs(repoFullName: string, installationId: number): Promise<OpenPR[]> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const open: OpenPR[] = [];
  for (let page = 1; ; page++) {
    const {data} = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner, repo, state: "open", per_page: 100, page,
    });
    open.push(...(data as unknown as OpenPR[]));
    if (data.length < 100) return open;
  }
}

export async function getIncrementalDiff(
  repoFullName: string,
  baseSha: string,
  headSha: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const response = await octokit.request(
    "GET /repos/{owner}/{repo}/compare/{basehead}",
    {
      owner,
      repo,
      basehead: `${baseSha}...${headSha}`,
      headers: {accept: "application/vnd.github.v3.diff"},
    },
  );

  return response.data as unknown as string;
}

/** The commit where two branches last met. */
export async function getMergeBase(
  repoFullName: string,
  a: string,
  b: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
    // Files are listed on the first page only, so this keeps the reply small.
    owner, repo, basehead: `${a}...${b}`, per_page: 1, page: 2,
  });
  return data.merge_base_commit.sha;
}

export async function getPushDiff(
  repoFullName: string,
  commitSha: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const response = await octokit.request(
    "GET /repos/{owner}/{repo}/commits/{ref}",
    {
      owner,
      repo,
      ref: commitSha,
      headers: {accept: "application/vnd.github.v3.diff"},
    },
  );

  return response.data as unknown as string;
}

export async function getFileAt(
  repoFullName: string,
  path: string,
  ref: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
    owner, repo, path, ref, headers: {accept: "application/vnd.github.raw+json"},
  });
  if (typeof data !== "string") throw new Error(`${path} is not a readable file`);
  return data;
}

export async function postPRReview(
  repoFullName: string,
  prNumber: number,
  issues: Finding[],
  /** Required so a forgetful caller can't overwrite findings with an all-clear. */
  carried: Finding[],
  summary: string,
  scanId: string,
  installationId: number,
  existingCommentId?: number | null,
  coverage?: ScanCoverage,
  /** duplicate_of id → where that issue is already listed, e.g. "PR #12". */
  trackedIn?: Map<string, string>,
): Promise<number> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const body = formatReviewBody(issues, carried, summary, scanId, !!existingCommentId, coverage, trackedIn);

  if (existingCommentId) {
    const {data} = await octokit.request(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      {owner, repo, comment_id: existingCommentId, body},
    );
    return data.id;
  }

  const {data} = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    {owner, repo, issue_number: prNumber, body},
  );
  return data.id;
}

export async function postCommitComment(
  repoFullName: string,
  commitSha: string,
  issues: Finding[],
  summary: string,
  scanId: string,
  installationId: number,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  // Nothing carried: push scans post a fresh comment per commit, never an edit.
  const body = formatReviewBody(issues, [], summary, scanId);

  await octokit.request(
    "POST /repos/{owner}/{repo}/commits/{commit_sha}/comments",
    {
      owner,
      repo,
      commit_sha: commitSha,
      body,
    },
  );
}

// --- Comment formatter ---

const PRODUCT_NAME = "Gitsentry.dev";
const PRODUCT_URL = process.env.PRODUCT_URL;

function formatFooter(summary: string, scanId: string, isUpdate: boolean): string {
  let footer = `> ${summary}\n\n`;
  footer += `💬 Comment \`/gitsentry rescan\` on this PR to re-run the scan at any time.\n\n`;
  footer += `_Powered by [${PRODUCT_NAME}](${PRODUCT_URL})`;
  if (scanId) footer += ` · scan \`${scanId.slice(0, 8)}\``;
  if (isUpdate) footer += ` · updated ${new Date().toUTCString()}`;
  footer += `_`;
  return footer;
}

function unreadCount(coverage?: ScanCoverage): number {
  if (!coverage) return 0;
  return coverage.unreadPaths?.length ?? Math.max(0, coverage.filesTotal - coverage.filesScanned);
}

/** A PR that only lost its docs is just a large one; unread code makes the scan partial. */
function partialLabel(coverage: ScanCoverage): string {
  const paths = coverage.unreadPaths;
  return paths?.length && paths.every(isLowRisk) ? "Large PR" : "Large PR, partly scanned";
}

/** What a large PR had no room for. Files the team ignores are never part of this. */
function describeUnread(coverage: ScanCoverage): string {
  const paths = coverage.unreadPaths ?? [];
  const code = paths.filter((p) => !isLowRisk(p)).sort((a, b) => readingRank(a) - readingRank(b));
  const extras = paths.length - code.length;
  const n = unreadCount(coverage) - extras;
  const extrasText = `${extras} document, style or image file${extras !== 1 ? "s were" : " was"}`;
  if (n === 0) return `This PR is too large for one scan, so ${extrasText} left out to make room for code.`;

  const shown = code.slice(0, 10).map(codeSpan);
  const more = n - shown.length;
  const list = shown.length ? `: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : "";
  const unread = `This PR is too large for one scan, so ${n} code or config file${n !== 1 ? "s" : ""} didn't fit and ${n !== 1 ? "were" : "was"} not fully read${list}.`;
  return extras ? `${unread} Another ${extrasText} left out to make room for code.` : unread;
}

function describeIgnored(coverage?: ScanCoverage): string {
  if (!coverage?.ignored) return "";
  const {count, latestPushOnly} = coverage.ignored;
  if (count === null) {
    return "Files that match this repo's ignore rules are skipped. They are only checked for leaked secrets.";
  }
  const one = count === 1;
  return (
    `${count} changed file${one ? "" : "s"}${latestPushOnly ? " in the latest push" : ""} ${one ? "was" : "were"} skipped ` +
    `because ${one ? "it matches" : "they match"} this repo's ignore rules. ` +
    `${one ? "It was" : "They were"} only checked for leaked secrets.`
  );
}

function formatCoverageNote(coverage?: ScanCoverage): string {
  const ignored = describeIgnored(coverage);
  const rules = ignored ? `> **Ignore rules** — ${ignored}\n\n` : "";
  if (coverage && unreadCount(coverage) > 0) {
    return `${rules}> ⚠️ **${partialLabel(coverage)}** — ${describeUnread(coverage)} Sign-in, payment and server code is read first. Smaller PRs are read in full.\n\n`;
  }
  if (!coverage?.truncated) return rules;
  return `${rules}> ⚠️ Large PR — surrounding context lines were reduced to fit the diff size budget. All ${coverage.filesTotal} ${ignored ? "other " : ""}changed files were scanned.\n\n`;
}

function formatIssue(issue: Finding): string {
  const emoji = SEVERITY_EMOJI[issue.severity] || "⚪";
  const label = CATEGORY_LABELS[issue.category] || issue.category;

  let out = `### ${emoji} ${issue.severity.toUpperCase()} — ${label}\n`;
  out += `**File:** \`${issue.file_path}\``;
  if (issue.line_number) out += ` · **Line:** ${issue.line_number}`;
  out += "\n\n";

  if (issue.code_snippet) {
    const ext = issue.file_path.split(".").pop() || "";
    out += `\`\`\`${ext}\n${issue.code_snippet}\n\`\`\`\n\n`;
  }

  out += `**Issue:** ${issue.description}\n\n`;
  out += `**Fix:** ${issue.fix_suggestion}\n\n`;
  out += `---\n\n`;
  return out;
}

/** Inline code that can't break out: branch names and model output may carry backticks or markup. */
export function codeSpan(text: string): string {
  return `\`${text.replace(/[`<>\r\n]/g, "")}\``;
}

// Issues already written up on another PR get one line each, folded away, instead of a full repeat.
function formatTrackedElsewhere(tracked: Array<{issue: Finding; where: string}>): string {
  const places = [...new Set(tracked.map((t) => t.where))];
  const n = tracked.length;
  let out = `<details>\n<summary>${n} issue${n !== 1 ? "s" : ""} already flagged in ${places.join(", ")}</summary>\n\n`;
  out += `> The same code is in this branch, so ${n !== 1 ? "they" : "it"} still count${n !== 1 ? "" : "s"} toward this PR's check. Resolving or dismissing on the dashboard clears every PR at once.\n\n`;
  for (const {issue, where} of sortBySeverity(tracked.map((t) => ({...t, severity: t.issue.severity})))) {
    const emoji = SEVERITY_EMOJI[issue.severity] || "⚪";
    const label = CATEGORY_LABELS[issue.category] || issue.category.replace(/[^\w -]/g, "");
    const loc = `${issue.file_path}${issue.line_number ? `:${issue.line_number}` : ""}`;
    out += `- ${emoji} **${issue.severity.toUpperCase()}** — ${label} in ${codeSpan(loc)} · see ${where}\n`;
  }
  out += `\n</details>\n\n`;
  return out;
}

function describeCounts(counts: ReturnType<typeof countBySeverity>): string {
  return (["critical", "high", "medium", "low"] as const)
    .filter((s) => counts[s] > 0)
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
}

const MAX_CHECK_ISSUES = 50;
const MAX_CHECK_DESCRIPTION = 200;

/** One line per issue for the check itself: severity, file and line, then what is wrong. */
function formatCheckIssues(issues: Finding[]): string {
  const lines = sortBySeverity(issues).slice(0, MAX_CHECK_ISSUES).map((issue) => {
    const label = CATEGORY_LABELS[issue.category] || issue.category.replace(/[^\w -]/g, "");
    const loc = `${issue.file_path}${issue.line_number ? `:${issue.line_number}` : ""}`;
    const text = issue.description.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
    const short = text.length > MAX_CHECK_DESCRIPTION ? `${text.slice(0, MAX_CHECK_DESCRIPTION)}…` : text;
    return `- ${SEVERITY_EMOJI[issue.severity] || "⚪"} **${issue.severity.toUpperCase()}** ${codeSpan(loc)} — ${label}: ${short}`;
  });
  const more = issues.length - lines.length;
  if (more > 0) lines.push(`- …and ${more} more in the PR comment.`);
  return lines.join("\n");
}

/** `carried` are still-open earlier findings this scan didn't re-read; reprinted so an edit never reads as clean. */
export function formatReviewBody(
  allIssues: Finding[],
  allCarried: Finding[],
  summary: string,
  scanId: string,
  isUpdate = false,
  coverage?: ScanCoverage,
  trackedIn?: Map<string, string>,
): string {
  const whereTracked = (f: Finding) => (f.duplicate_of ? trackedIn?.get(f.duplicate_of) : undefined);
  const issues = allIssues.filter((f) => !whereTracked(f));
  const carried = allCarried.filter((f) => !whereTracked(f));
  const tracked = [...allIssues, ...allCarried]
    .filter((f) => whereTracked(f))
    .map((issue) => ({issue, where: whereTracked(issue)!}));

  let body = `## 🔐 ${PRODUCT_NAME} Security Scan\n\n`;

  if (issues.length === 0 && carried.length === 0) {
    body += formatCoverageNote(coverage);
    if (tracked.length) {
      body += `**No new security issues** in this PR.\n\n`;
      body += formatTrackedElsewhere(tracked);
    } else {
      body += unreadCount(coverage) > 0
        ? `**No security issues found** in the files that were read.\n\n`
        : `**No security issues found** in this PR. ✅\n\n`;
    }
    body += formatFooter(summary, scanId, isUpdate);
    return body;
  }
  body += formatCoverageNote(coverage);

  const total = issues.length + carried.length;
  const counts = countBySeverity([...issues, ...carried]);

  const breakdown = describeCounts(counts);

  body += `Found **${total} issue${total !== 1 ? "s" : ""}** in this PR`;
  if (breakdown) body += ` (${breakdown})`;
  body += `\n\n---\n\n`;

  if (issues.length && carried.length) {
    body += `#### Introduced by the latest commits\n\n`;
  }
  for (const issue of sortBySeverity(issues)) body += formatIssue(issue);

  if (carried.length) {
    body += `#### Still open from earlier commits\n\n`;
    body += issues.length === 0
      ? `> The latest commits are clean, but these issues from earlier in the PR have not been addressed. This scan did not re-read the code they live in, so they stand until a commit touches that code.\n\n`
      : `> Raised by an earlier scan of this PR and not yet addressed. Line numbers are from the commit that raised them and may have shifted.\n\n`;
    for (const issue of sortBySeverity(carried)) body += formatIssue(issue);
  }

  if (tracked.length) body += formatTrackedElsewhere(tracked);

  body += formatFooter(summary, scanId, isUpdate);
  return body;
}

// GitHub refuses very large comparisons, so a sweep then looks back less far.
const SWEEP_LOOKBACK = [50, 20, 5];

const isTooLarge = (err: unknown) => [406, 422].includes((err as {status?: number}).status ?? 0);

export async function getSweepDiff(
  repoFullName: string,
  branch: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const {data: commits} = await octokit.request(
    "GET /repos/{owner}/{repo}/commits",
    {owner, repo, sha: branch, per_page: SWEEP_LOOKBACK[0] + 1},
  );

  if (!commits.length) return "";
  if (commits.length === 1) {
    return getPushDiff(repoFullName, commits[0].sha, installationId);
  }

  const lookbacks = [...new Set(SWEEP_LOOKBACK.map((n) => Math.min(n, commits.length - 1)))];
  for (const [i, lookback] of lookbacks.entries()) {
    try {
      const response = await octokit.request(
        "GET /repos/{owner}/{repo}/compare/{basehead}",
        {
          owner,
          repo,
          basehead: `${commits[lookback].sha}...${commits[0].sha}`,
          headers: {accept: "application/vnd.github.v3.diff"},
        },
      );
      return response.data as unknown as string;
    } catch (err) {
      if (!isTooLarge(err) || i === lookbacks.length - 1) throw err;
      console.warn(`[github] ${lookback}-commit sweep of ${repoFullName} is too large — looking back less far`);
    }
  }
  return "";
}

export async function postCheckRun(
  repoFullName: string,
  headSha: string,
  findings: Finding[],
  /** Still-open earlier findings; the gate must count them or an unrelated commit turns it green. */
  carried: Finding[],
  installationId: number,
  coverage?: ScanCoverage,
  blockOn: BlockLevel = "any",
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const all = [...findings, ...carried];
  const total = all.length;
  const blocking = all.filter((f) => blocksMerge(blockOn, f));
  const warnings = all.filter((f) => !blocksMerge(blockOn, f));

  let conclusion: "success" | "failure" | "neutral";
  let title: string;
  let summary: string;

  const partial = coverage && unreadCount(coverage) > 0 ? describeUnread(coverage) : "";

  if (total === 0 && partial) {
    // Neutral still lets the PR merge, but never shows a green tick over code nobody read.
    conclusion = "neutral";
    title = `${partialLabel(coverage!)}: no issues in the files read`;
    summary = `Gitsentry.dev found no security issues in the files it read. ${partial}\n\nSmaller PRs are read in full.`;
  } else if (total === 0) {
    conclusion = "success";
    title = "No security issues found";
    summary = "Gitsentry.dev scanned this PR and found no security issues.";
  } else {
    // Warnings are neutral: the PR can merge, but the check never looks clean.
    conclusion = blocking.length ? "failure" : "neutral";
    title = blocking.length
      ? `${blocking.length} security issue${blocking.length !== 1 ? "s" : ""} found: ${describeCounts(countBySeverity(blocking))}`
      : `${warnings.length} warning${warnings.length !== 1 ? "s" : ""}: ${describeCounts(countBySeverity(warnings))}`;
    if (blocking.length && warnings.length) {
      title += `, plus ${warnings.length} warning${warnings.length !== 1 ? "s" : ""}`;
    }
    const sections: string[] = [];
    if (blocking.length) {
      sections.push(`Resolve ${blocking.length !== 1 ? "these" : "this"} before merging:\n\n${formatCheckIssues(blocking)}`);
    }
    if (warnings.length) {
      sections.push(
        `**Warnings.** This repo only blocks merging on critical and high severity issues:\n\n${formatCheckIssues(warnings)}`,
      );
    }
    summary =
      `${sections.join("\n\n")}\n\n` +
      "To dismiss a false positive, visit your [Gitsentry dashboard](" +
      PRODUCT_URL +
      "/dashboard).";
    if (partial) summary += `\n\n**${partialLabel(coverage!)}:** ${partial}`;
  }

  const ignored = describeIgnored(coverage);
  if (ignored) summary += `\n\n**Ignore rules:** ${ignored}`;

  await finishCheckRun({octokit, owner, repo}, headSha, conclusion, {title, summary});
}

type Octokit = Awaited<ReturnType<typeof getOctokit>>;
type RepoRef = {octokit: Octokit; owner: string; repo: string};
type CheckOutput = {title: string; summary: string};

async function listCheckRuns({octokit, owner, repo}: RepoRef, headSha: string) {
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
    owner,
    repo,
    ref: headSha,
    check_name: CHECK_NAME,
    app_id: Number(process.env.GITHUB_APP_ID),
    filter: "all",
    per_page: 100,
  });
  return data.check_runs;
}

/** Whether we answered this commit, or are about to. A cancelled check still blocks, so it doesn't count. */
export async function hasCheckRun(repoFullName: string, headSha: string, installationId: number): Promise<boolean> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const runs = await listCheckRuns({octokit, owner, repo}, headSha);
  return runs.some((run) => run.conclusion !== "cancelled");
}

/** Turns the waiting check into the result. One left waiting would block the PR for good. */
async function finishCheckRun(
  ref: RepoRef,
  headSha: string,
  conclusion: "success" | "failure" | "neutral" | "timed_out",
  output: CheckOutput,
): Promise<void> {
  const {octokit, owner, repo} = ref;
  const result = {status: "completed" as const, conclusion, output};
  try {
    const waiting = (await listCheckRuns(ref, headSha)).filter((run) => run.status !== "completed");
    for (const run of waiting) {
      await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
        owner, repo, check_run_id: run.id, ...result,
      });
    }
    if (waiting.length) return;
  } catch (err) {
    // A new run replaces the waiting one, so the result still counts.
    console.warn(`[github] waiting check not updated for ${owner}/${repo}:`, (err as Error).message);
  }
  await octokit.request("POST /repos/{owner}/{repo}/check-runs", {
    owner, repo, name: CHECK_NAME, head_sha: headSha, ...result,
  });
}

const PROGRESS_COPY = {
  settling: {
    status: "queued",
    title: "Waiting for more pushes",
    summary:
      "Gitsentry.dev waits a couple of minutes after a push, so several quick pushes count as " +
      "one scan. The scan then starts by itself, and the result appears here.",
  },
  starting: {
    status: "queued",
    title: "Scan starting",
    summary: "Gitsentry.dev is about to scan this PR. The result appears here.",
  },
  scanning: {
    status: "in_progress",
    title: "Scanning this PR",
    summary: "Gitsentry.dev is reading the changes. The result appears here.",
  },
} as const;

/** Shows the check before there is a result. Await it, or it could land after the result and block the PR. */
export async function postCheckProgress(
  repoFullName: string,
  headSha: string,
  installationId: number,
  stage: keyof typeof PROGRESS_COPY,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {status, title, summary} = PROGRESS_COPY[stage];
  const progress = {status, output: {title, summary}};

  const waiting = (await listCheckRuns({octokit, owner, repo}, headSha)).find((run) => run.status !== "completed");
  if (waiting) {
    await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
      owner, repo, check_run_id: waiting.id, ...progress,
    });
    return;
  }
  await octokit.request("POST /repos/{owner}/{repo}/check-runs", {
    owner, repo, name: CHECK_NAME, head_sha: headSha, ...progress,
  });
}

const CANCEL_COPY = {
  superseded: {
    title: "Replaced by a newer push",
    summary: "A newer push arrived before this commit was scanned. See the check on the latest commit.",
  },
  draft: {
    title: "Waiting until this PR is ready for review",
    summary: "This PR went back to draft, so it was not scanned. The scan starts when it is marked ready.",
  },
};

/** Closes a waiting check for a commit that won't be scanned. "cancelled" keeps merging blocked. */
export async function cancelWaitingCheck(
  repoFullName: string,
  headSha: string,
  installationId: number,
  reason: keyof typeof CANCEL_COPY,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  for (const run of await listCheckRuns({octokit, owner, repo}, headSha)) {
    if (run.status === "completed") continue;
    await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
      owner, repo, check_run_id: run.id, status: "completed", conclusion: "cancelled", output: CANCEL_COPY[reason],
    });
  }
}

// Paddle sets plan:"free" on lapse, so status is the only sign the org's repos
// may still carry our branch protection.
const LAPSED_SUBSCRIPTION_STATUSES = new Set(["canceled", "past_due", "paused", "payment_failed"]);

/** Whether our check may be required (an unreported PR would block forever); lapsed orgs included since protection removal is best-effort. */
export function hasRequiredCheck(
  org: {plan?: string | null; subscription_status?: string | null} | null,
): boolean {
  if (!org) return false;
  const status = org.subscription_status;
  if (org.plan === "pro" && (status === "active" || status == null)) return true;
  return !!status && LAPSED_SUBSCRIPTION_STATUSES.has(status);
}

/** Deliberate skips only; a scan that ran and failed goes through postIncompleteCheckRun. */
export type SkippedScanReason =
  | "no_scannable_changes"
  | "dependency_bot"
  | "release_automation"
  | "skipped_branch"
  | "skipped_label"
  | "ignored_paths"
  | "inactive_pr"
  | "quota_exceeded"
  | "subscription_inactive"
  | "no_org";

const SKIP_COPY: Record<SkippedScanReason, {title: string; summary: string}> = {
  no_scannable_changes: {
    title: "No scannable changes",
    summary:
      "This PR changes no application code — the diff is empty, or contains only " +
      "lockfiles and generated output. There was nothing for Gitsentry.dev to scan.",
  },
  dependency_bot: {
    title: "Dependency update — not scanned",
    summary:
      "Gitsentry.dev does not scan dependency-update PRs: they change lockfiles and " +
      "manifests rather than application code. Review the upstream changelog as usual.",
  },
  release_automation: {
    title: "Release automation — not scanned",
    summary:
      "This PR was opened by release automation and only bumps versions and " +
      "changelogs, so Gitsentry.dev did not scan it.",
  },
  skipped_branch: {
    title: "Not scanned: this target branch is skipped",
    summary:
      "This repo's settings skip PRs into this branch, so this PR was **not scanned for " +
      `security issues**. Change this in your [Gitsentry dashboard](${PRODUCT_URL}/dashboard).`,
  },
  skipped_label: {
    title: "Not scanned: this PR has a skip label",
    summary:
      "This repo's settings skip PRs with one of this PR's labels, so it was **not scanned for " +
      "security issues**. Remove the label to have it scanned.",
  },
  ignored_paths: {
    title: "Only ignored files changed",
    summary:
      "Every changed file is in a path this repo ignores, so they were checked for leaked " +
      "secrets only. None were found, and no scan was used.",
  },
  inactive_pr: {
    title: "Not scanned: inactive PR",
    summary:
      "This PR was already open when this check became required, and had no activity for two weeks, " +
      "so it was **not scanned for security issues**. Push a commit or comment `/gitsentry scan` to scan it.",
  },
  quota_exceeded: {
    title: "Monthly scan limit reached",
    summary: "",
  },
  subscription_inactive: {
    title: "Scanning paused — subscription inactive",
    summary:
      "Your subscription has ended, so this PR was **not scanned for security issues**. " +
      `Reactivate it from your [Gitsentry dashboard](${PRODUCT_URL}/dashboard) to resume scanning.`,
  },
  no_org: {
    title: "Not scanned — installation incomplete",
    summary:
      "Gitsentry.dev has no organisation record for this repository, so this PR was " +
      "**not scanned for security issues**. Reinstall the app, or contact support, to " +
      "finish setting it up.",
  },
};

/** Neutral (merge allowed) on purpose: a deliberate skip, unlike a failed scan, must not block merges over billing. */
export async function postSkippedCheckRun(
  repoFullName: string,
  headSha: string,
  installationId: number,
  reason: SkippedScanReason,
  /** Only for "quota_exceeded", which names the plan and its limit. */
  quota?: {plan: string; limit: number},
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  // Some callers write no scan row, so redeliveries are deduped here. On lookup
  // failure post anyway: a duplicate is cosmetic, a missing check blocks merge.
  try {
    const runs = await listCheckRuns({octokit, owner, repo}, headSha);
    if (runs.length && runs.every((run) => run.status === "completed" && run.conclusion !== "cancelled")) return;
  } catch (err) {
    console.warn(
      `[github] check-run lookup failed for ${repoFullName}@${headSha.slice(0, 7)} — posting anyway:`,
      (err as Error).message,
    );
  }

  const copy = SKIP_COPY[reason];
  const summary =
    reason === "quota_exceeded"
      ? `This PR was **not scanned for security issues**: this month's ${
          quota?.limit ?? 10
        } scans on the ${PLAN_LABELS[quota?.plan ?? "free"] ?? "Free"} plan are used up.\n\n` +
        `Scanning resumes next month, or as soon as you ` +
        `[buy extra scans](${PRODUCT_URL}/dashboard/billing)${quota?.plan === "pro" ? "" : " or upgrade"}.`
      : copy.summary;

  await finishCheckRun({octokit, owner, repo}, headSha, "neutral", {title: copy.title, summary});
}

/** "timed_out", not "neutral": a security gate must not open because our pipeline failed; Re-run rescans. */
export async function postIncompleteCheckRun(
  repoFullName: string,
  headSha: string,
  installationId: number,
  creditRefunded: boolean,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  await finishCheckRun({octokit, owner, repo}, headSha, "timed_out", {
    title: "Scan did not complete",
    summary:
      "Gitsentry.dev started scanning this commit but the scan never finished, " +
      "so this PR has not been checked for security issues.\n\n" +
      (creditRefunded ? "The scan credit has been refunded to your account.\n\n" : "") +
      "Click **Re-run** on this check to scan the PR again, or start a rescan from your " +
      `[Gitsentry dashboard](${PRODUCT_URL}/dashboard).`,
  });
}

// --- Branch protection ---

const CHECK_NAME = "Gitsentry Security Scan";

/** Requires our check, keeping existing rules. Returns whether we created the rule; null if it was already there. */
async function requireCheck({octokit, owner, repo}: RepoRef, branch: string): Promise<boolean | null> {
  let existing: {required_status_checks?: {contexts?: string[]}} | null = null;
  try {
    const {data} = await octokit.request(
      "GET /repos/{owner}/{repo}/branches/{branch}/protection",
      {owner, repo, branch},
    );
    existing = data;
  } catch (err) {
    // Only a 404 means unprotected; on any other error the PUT below could replace the repo's own rules.
    if ((err as {status?: number}).status !== 404) throw err;
  }

  if (!existing) {
    await octokit.request("PUT /repos/{owner}/{repo}/branches/{branch}/protection", {
      owner,
      repo,
      branch,
      required_status_checks: {strict: false, contexts: [CHECK_NAME]},
      enforce_admins: false,
      required_pull_request_reviews: null,
      restrictions: null,
    });
    return true;
  }
  if (existing.required_status_checks?.contexts?.includes(CHECK_NAME)) return null;

  if (existing.required_status_checks) {
    await octokit.request(
      "POST /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts",
      {owner, repo, branch, contexts: [CHECK_NAME]},
    );
  } else {
    // The contexts endpoint 404s until required checks are switched on.
    await octokit.request(
      "PATCH /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks",
      {owner, repo, branch, strict: false, contexts: [CHECK_NAME]},
    );
  }
  return false;
}

/**
 * Requires our check on the default branch, keeping any existing protection. Returns that branch.
 * Never a PR's own branch: protection stops it being force-pushed or deleted.
 */
export async function setupBranchProtection(
  repoFullName: string,
  installationId: number,
): Promise<string> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data: details} = await octokit.request("GET /repos/{owner}/{repo}", {owner, repo});
  await requireCheck({octokit, owner, repo}, details.default_branch);
  return details.default_branch;
}

/** Requires our check on one named branch. */
export async function protectBranch(
  repoFullName: string,
  branch: string,
  installationId: number,
): Promise<boolean | null> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  return requireCheck({octokit, owner, repo}, branch);
}

/** Whether the branch requires our check, by branch protection or by a ruleset. */
export async function requiresOurCheck(repoFullName: string, branch: string, installationId: number): Promise<boolean> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const {data} = await octokit.request("GET /repos/{owner}/{repo}/branches/{branch}", {owner, repo, branch});
  if (data.protection?.required_status_checks?.contexts?.includes(CHECK_NAME)) return true;
  try {
    const {data: rules} = await octokit.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
      owner, repo, branch, per_page: 100,
    });
    return rules.some(
      (rule) =>
        rule.type === "required_status_checks" &&
        !!rule.parameters?.required_status_checks.some((check) => check.context === CHECK_NAME),
    );
  } catch (err) {
    // Some GitHub plans have no rulesets.
    if ([403, 404].includes((err as {status?: number}).status ?? 0)) return false;
    throw err;
  }
}

/** Which of these branches exist in the repo. */
export async function existingBranches(
  repoFullName: string,
  names: string[],
  installationId: number,
): Promise<string[]> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");
  const found = await Promise.all(
    names.map(async (branch) => {
      try {
        const {data} = await octokit.request("GET /repos/{owner}/{repo}/branches/{branch}", {owner, repo, branch});
        // GitHub redirects a renamed branch's old name to the new one.
        return data.name === branch;
      } catch (err) {
        if ((err as {status?: number}).status === 404) return false;
        throw err;
      }
    }),
  );
  return names.filter((_, i) => found[i]);
}

export async function postSyncSkipComment(
  repoFullName: string,
  prNumber: number,
  linesAdded: number,
  installationId: number,
  existingCommentId?: number | null,
): Promise<number> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const lineWord = linesAdded === 1 ? "line" : "lines";
  const body = [
    `## 🔐 ${PRODUCT_NAME} — Update Skipped`,
    "",
    `Last scan found **no issues** ✅ · this push added only **${linesAdded} ${lineWord}** of new code. Re-scan skipped to protect your monthly quota.`,
    "",
    `Comment \`/gitsentry rescan\` to scan this update manually.`,
    "",
    `_Powered by [${PRODUCT_NAME}](${PRODUCT_URL})_`,
  ].join("\n");

  if (existingCommentId) {
    const {data} = await octokit.request(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      {owner, repo, comment_id: existingCommentId, body},
    );
    return data.id;
  }

  const {data} = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    {owner, repo, issue_number: prNumber, body},
  );
  return data.id;
}

export async function postBotPRSkipComment(
  repoFullName: string,
  prNumber: number,
  botLogin: string,
  installationId: number,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const body = [
    `## 🔐 ${PRODUCT_NAME} Security Scan`,
    "",
    `This PR was opened by **@${botLogin}** (a bot). To protect your monthly scan quota, automatic scanning is paused for bot-authored PRs on this plan.`,
    "",
    `Comment \`/gitsentry scan\` on this PR to run a security scan manually.`,
    "",
    `_Powered by [${PRODUCT_NAME}](${PRODUCT_URL})_`,
  ].join("\n");

  await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    {owner, repo, issue_number: prNumber, body},
  );
}

// --- Project classifier support ---

// Any small root-level file outside these extensions is treated as a manifest.
const SOURCE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "rb", "go", "java", "kt", "scala", "cs", "fs", "vb",
  "cpp", "cc", "c", "h", "hpp", "rs", "swift", "m",
  "php", "lua", "ex", "exs", "erl", "hs", "ml", "r", "dart",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "md", "txt", "rst", "adoc", "html", "css", "scss", "svg", "png",
  "jpg", "jpeg", "gif", "ico", "woff", "woff2", "ttf", "eot",
  "lock", "sum", "log",
]);

const DOC_NAME_RE = /^(readme|license|licence|changelog|contributing|authors|notice|patents|codeowners|security)/i;

function looksLikeManifest(path: string): boolean {
  if (path.includes("/")) return false;
  if (DOC_NAME_RE.test(path)) return false;
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (SOURCE_EXTS.has(ext)) return false;
  return true;
}

export async function fetchRepoManifestFiles(
  repoFullName: string,
  branch: string,
  installationId: number,
): Promise<string | null> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  let rootFiles: Array<{path?: string; type?: string; size?: number; sha?: string}> = [];
  try {
    const {data: tree} = await octokit.request(
      "GET /repos/{owner}/{repo}/git/trees/{ref}",
      {owner, repo, ref: branch},
    );
    rootFiles = (tree.tree ?? []).filter(
      (f: {path?: string; type?: string; size?: number}) =>
        f.type === "blob" &&
        typeof f.path === "string" &&
        looksLikeManifest(f.path) &&
        (f.size ?? 0) < 50_000,
    );
  } catch {
    return null;
  }

  if (!rootFiles.length) return null;

  const results = await Promise.all(
    rootFiles.slice(0, 5).map(async (f) => {
      try {
        const {data} = await octokit.request(
          "GET /repos/{owner}/{repo}/contents/{path}",
          {owner, repo, path: f.path!, ref: branch},
        );
        if (data && "content" in data && typeof data.content === "string") {
          const content = Buffer.from(data.content, "base64").toString("utf8");
          return `=== ${f.path} ===\n${content.slice(0, 3_000)}`;
        }
      } catch { /* skip */ }
      return null;
    }),
  );

  const combined = results.filter(Boolean).join("\n\n");
  return combined || null;

  return null;
}

// --- Security context discovery ---

const MAX_FILE_BYTES = 4_000;
const MAX_AUTH_FILES = 10;
const SOURCE_EXT = /\.(ts|tsx|js|jsx|py|rb|go|java|php|cs|rs|swift|kt)$/i;

/** Shared with securityContext.ts so cache invalidation uses the same rule. */
export function isAuthRelevantPath(filePath: string): boolean {
  if (filePath === ".gitsentry/context.md") return true;
  const basename = filePath.split("/").pop() ?? "";
  if (!SOURCE_EXT.test(basename)) return false;

  if (/^(auth|middleware|session|passport|guard|guards)\.(ts|tsx|js|jsx|py|rb|go|java|php|cs|rs|swift|kt)$/i.test(basename)) return true;

  if (/^auth[-_.]/i.test(basename) || /[-_.]auth\./i.test(basename)) return true;

  if (/auth[-_](config|helper|utils|service|guard|middleware|provider|context|client)\./i.test(basename)) return true;

  // Route handlers under /auth/ (NextAuth.js/Auth.js).
  if (/^route\.(ts|js|tsx|jsx)$/i.test(basename) && /\/auth\//i.test(filePath)) return true;

  if (/\[\.\.\.nextauth\]/i.test(filePath)) return true;

  return false;
}

export async function fetchRepoAuthFiles(
  repoFullName: string,
  branch: string,
  installationId: number,
): Promise<{path: string; content: string}[]> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  let pathsToFetch: string[];

  try {
    const { data: commit } = await octokit.request(
      "GET /repos/{owner}/{repo}/commits/{ref}",
      { owner, repo, ref: branch },
    );
    const treeSha = (commit.commit as { tree: { sha: string } }).tree.sha;

    const { data: tree } = await octokit.request(
      "GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
      { owner, repo, tree_sha: treeSha, recursive: "1" },
    );

    const items = (tree.tree as Array<{ path?: string; type?: string }>) ?? [];
    pathsToFetch = items
      .filter((item) => item.type === "blob" && item.path && isAuthRelevantPath(item.path))
      .map((item) => item.path as string)
      .sort((a, b) => a.split("/").length - b.split("/").length)
      .slice(0, MAX_AUTH_FILES);
  } catch (err) {
    console.warn("[github] fetchRepoAuthFiles tree walk failed:", (err as Error).message);
    return [];
  }

  if (pathsToFetch.length === 0) return [];

  const results = await Promise.allSettled(
    pathsToFetch.map(async (path) => {
      const { data } = await octokit.request(
        "GET /repos/{owner}/{repo}/contents/{path}",
        { owner, repo, path, ref: branch },
      );
      if (data && "content" in data && typeof data.content === "string") {
        const content = Buffer.from(data.content, "base64").toString("utf8");
        return { path, content: content.slice(0, MAX_FILE_BYTES) };
      }
      return null;
    }),
  );

  return results
    .filter(
      (r): r is PromiseFulfilledResult<{ path: string; content: string }> =>
        r.status === "fulfilled" && r.value !== null,
    )
    .map((r) => r.value);
}

/** Swallows 404: no protection means nothing to remove. */
export async function removeBranchProtection(
  repoFullName: string,
  branch: string,
  installationId: number,
): Promise<void> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  try {
    await octokit.request(
      "DELETE /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts",
      {owner, repo, branch, contexts: [CHECK_NAME]},
    );
  } catch (err) {
    if ((err as {status?: number}).status !== 404) throw err;
  }
}

const PLAN_LABELS: Record<string, string> = {free: "Free", starter: "Starter", pro: "Pro"};

/** Returns the PR comment id so the next push updates it instead of stacking; null for commit targets. */
export async function postUpgradeComment(
  repoFullName: string,
  target: {prNumber?: number | null; commitSha?: string | null},
  installationId: number,
  plan: string = "free",
  scanLimit: number = 10,
  existingCommentId?: number | null,
): Promise<number | null> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const planLabel = PLAN_LABELS[plan] ?? "Free";
  const buyLine = `**[Buy extra scans](${PRODUCT_URL}/dashboard/billing)** to keep scanning this month.`;
  const upgradeLine =
    plan === "pro"
      ? buyLine
      : `${buyLine} Or upgrade for more scans every month${plan === "free" ? " and private repo support" : " and merge blocking"}.`;

  const body = [
    `## 🔐 ${PRODUCT_NAME} — ${planLabel} Plan Limit Reached`,
    "",
    `You've used all **${scanLimit} scans** for this month on the ${planLabel} plan. This commit was not scanned.`,
    "",
    upgradeLine,
    "",
    `_Powered by [${PRODUCT_NAME}](${PRODUCT_URL})_`,
  ].join("\n");

  if (target.prNumber != null) {
    if (existingCommentId) {
      const {data} = await octokit.request(
        "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
        {owner, repo, comment_id: existingCommentId, body},
      );
      return data.id;
    }
    const {data} = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      {
        owner,
        repo,
        issue_number: target.prNumber,
        body,
      },
    );
    return data.id;
  } else if (target.commitSha) {
    await octokit.request(
      "POST /repos/{owner}/{repo}/commits/{commit_sha}/comments",
      {
        owner,
        repo,
        commit_sha: target.commitSha,
        body,
      },
    );
  }
  return null;
}

export async function postSubscriptionPausedComment(
  repoFullName: string,
  prNumber: number,
  installationId: number,
  existingCommentId?: number | null,
): Promise<number> {
  const octokit = await getOctokit(installationId);
  const [owner, repo] = repoFullName.split("/");

  const body = [
    `## ⏸️ ${PRODUCT_NAME} — Scanning Paused`,
    "",
    "Your subscription has ended, so **private-repo scanning is currently disabled** — this PR was not scanned. Public repositories are still scanned on the free plan.",
    "",
    `**[Resubscribe](${PRODUCT_URL}/dashboard/billing)** to re-enable private-repo scans, security sweeps, and PR check runs.`,
    "",
    `_Powered by [${PRODUCT_NAME}](${PRODUCT_URL})_`,
  ].join("\n");

  if (existingCommentId) {
    const {data} = await octokit.request(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      {owner, repo, comment_id: existingCommentId, body},
    );
    return data.id;
  }

  const {data} = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    {owner, repo, issue_number: prNumber, body},
  );
  return data.id;
}
