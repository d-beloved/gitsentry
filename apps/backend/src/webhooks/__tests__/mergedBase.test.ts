// Pushes to an open PR, scanned from real git history served through a fake GitHub API.
const mockRequest = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request: mockRequest})})),
}));
jest.mock("../../db/queries", () => ({
  saveScan: jest.fn().mockResolvedValue({id: "scan-1", repo_id: "repo-1"}),
  getOrgByInstallationId: jest.fn(),
  scanExistsForCommit: jest.fn().mockResolvedValue(false),
  getLastPRScanResult: jest.fn(),
  getOpenPRFindings: jest.fn(),
  getUnreadPaths: jest.fn(),
  getScanSettings: jest.fn(),
  getPreviousPRCommentId: jest.fn().mockResolvedValue(null),
  getRepoIdByFullName: jest.fn().mockResolvedValue("repo-1"),
  claimWebhookKey: jest.fn().mockResolvedValue(true),
  releaseWebhookKey: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/queue", () => ({dispatchScan: jest.fn()}));
jest.mock("../../lib/settle", () => ({
  deferScan: jest.fn().mockResolvedValue(false),
  settleSeconds: jest.fn(() => 0),
}));

import {execFileSync} from "child_process";
import {mkdtempSync, rmSync, writeFileSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import parseDiff from "parse-diff";
import {handlePR} from "../pullRequest";
import {getLastPRScanResult, getOpenPRFindings, getOrgByInstallationId, getScanSettings, getUnreadPaths} from "../../db/queries";
import {dispatchScan} from "../../lib/queue";
import {keepOwnChanges} from "../../lib/ownChanges";
import {DEFAULT_SCAN_SETTINGS} from "../../lib/repoSettings";

let dir: string;
const ENV = {
  PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (...args: string[]): string =>
  execFileSync("git", args, {cwd: dir, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1e8});
const sha = (ref: string) => git("rev-parse", ref).trim();

/** Writes the files and commits them on the current branch, finishing a merge if one is open. */
function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git("add", "-A");
  git("commit", "-qm", "c");
  return sha("HEAD");
}
function onMain(files: Record<string, string>): void {
  git("checkout", "-q", "main");
  commit(files);
  git("checkout", "-q", "pr");
}
function mergeMain(...args: string[]): void {
  git("merge", "-q", "--no-edit", ...args, "main");
}
function startMerge(): void {
  try {
    git("merge", "-q", "--no-commit", "--no-ff", "main");
  } catch {
    // Conflicts are resolved by the commit that follows.
  }
}

const numbered = (from: number, to: number) =>
  Array.from({length: to - from + 1}, (_, i) => `line ${from + i}`);
const LINES = numbered(1, 60);
/** The shared file, with some 1-based lines replaced. Null drops the line. */
const shared = (edits: Record<number, string | null> = {}) =>
  LINES.map((line, i) => (i + 1 in edits ? edits[i + 1] : line)).filter((l) => l !== null).join("\n") + "\n";

function fakeGitHub(route: string, params: Record<string, any>): {data: unknown} {
  const wantsDiff = String(params.headers?.accept ?? "").includes("diff");
  if (route.startsWith("GET /repos/{owner}/{repo}/compare/")) {
    const [from, to] = params.basehead.split("...");
    try {
      if (wantsDiff) return {data: git("diff", `${from}...${to}`)};
      const base = git("merge-base", from, to).trim();
      return {data: {merge_base_commit: {sha: base}}};
    } catch {
      throw Object.assign(new Error("Not Found"), {status: 404});
    }
  }
  if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}") {
    if (wantsDiff) return {data: git("diff", "main...pr")};
    return {data: {head: {sha: sha("pr")}, base: {sha: sha("main"), ref: "main"}}};
  }
  return {data: {check_runs: []}};
}

/** Delivers the push, as if `last` was the last commit with a result. */
async function push(last: string): Promise<void> {
  (getLastPRScanResult as jest.Mock).mockResolvedValue({findingsCount: 0, commitSha: last});
  await handlePR({
    action: "synchronize",
    pull_request: {
      number: 7, title: "x", user: {login: "dev", type: "User"},
      head: {sha: sha("pr"), ref: "pr"}, base: {ref: "main"}, labels: [],
    },
    repository: {id: 5, full_name: "acme/app", private: false, owner: {id: 1, login: "acme", avatar_url: null}},
    installation: {id: 42},
  });
  await new Promise((r) => setImmediate(r));
}

const job = () => (dispatchScan as jest.Mock).mock.calls[0]?.[0] as {diff: string; incremental: boolean; omittedPaths: string[]};
const scannedFiles = () => parseDiff(job().diff).map((f) => (f.to === "/dev/null" ? f.from : f.to));
const changed = (sign: "+" | "-") =>
  parseDiff(job().diff).flatMap((f) => f.chunks.flatMap((c) => c.changes))
    .filter((c) => c.content.startsWith(sign)).map((c) => c.content.slice(1));
const finalCheck = () =>
  mockRequest.mock.calls.filter(([route, p]) => route.endsWith("/check-runs") && p.status === "completed").map(([, p]) => p);
const wholePR = () => git("diff", "main...pr");

let last: string;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "a2V5";
  mockRequest.mockImplementation(async (route, params) => fakeGitHub(route, params));
  (getOrgByInstallationId as jest.Mock).mockResolvedValue({id: "org-1", plan: "pro", subscription_status: "active"});
  (getScanSettings as jest.Mock).mockResolvedValue(DEFAULT_SCAN_SETTINGS);
  (getOpenPRFindings as jest.Mock).mockResolvedValue([]);
  (getUnreadPaths as jest.Mock).mockResolvedValue([]);

  dir = mkdtempSync(join(tmpdir(), "merged-base-"));
  git("init", "-q", "-b", "main");
  commit({"shared.ts": shared(), "other.ts": "other 1\n"});
  git("checkout", "-qb", "pr");
  last = commit({"feature.ts": "feature 1\n", "shared.ts": shared({10: "pr edit 10"})});
});
afterEach(() => {
  jest.restoreAllMocks();
  rmSync(dir, {recursive: true, force: true});
});

describe("a push that only merges the base branch in", () => {
  const issue = {severity: "high", category: "xss", file_path: "shared.ts", description: "d"};
  beforeEach(() => {
    onMain({"base.ts": "eval(input)\n", "shared.ts": shared({40: "base edit 40"})});
    mergeMain();
  });

  it("scans nothing, and carries the earlier clean result over", async () => {
    await push(last);
    expect(dispatchScan).not.toHaveBeenCalled();
    expect(finalCheck()).toEqual([expect.objectContaining({conclusion: "success", head_sha: sha("pr")})]);
  });

  it("stays failed while an earlier issue is open", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([issue]);
    await push(last);
    expect(dispatchScan).not.toHaveBeenCalled();
    expect(finalCheck()).toEqual([expect.objectContaining({conclusion: "failure"})]);
  });

  it("is not green while an earlier scan left files unread", async () => {
    (getUnreadPaths as jest.Mock).mockResolvedValue(["feature.ts"]);
    await push(last);
    expect(finalCheck()).toEqual([expect.objectContaining({conclusion: "neutral"})]);
  });

  it("fails the check rather than leave it waiting when the earlier result can't be read", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (getOpenPRFindings as jest.Mock).mockRejectedValue(new Error("db down"));
    await expect(push(last)).rejects.toThrow("db down");
    await new Promise((r) => setImmediate(r));
    expect(finalCheck()).toEqual([expect.objectContaining({conclusion: "timed_out"})]);
  });

  it("says nothing on a plan that has no check", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue({id: "org-1", plan: "starter", subscription_status: "active"});
    await push(last);
    expect(dispatchScan).not.toHaveBeenCalled();
    expect(mockRequest.mock.calls.filter(([route]) => !route.startsWith("GET "))).toEqual([]);
  });
});

describe("a push that merges the base branch and changes the PR", () => {
  it("scans only the PR's new change", async () => {
    onMain({"base.ts": "eval(input)\n", "other.ts": "other 1\nbase 2\n"});
    mergeMain();
    commit({"feature.ts": "feature 1\nfeature 2\n"});
    await push(last);
    expect(scannedFiles()).toEqual(["feature.ts"]);
    expect(changed("+")).toEqual(["feature 2"]);
    expect(job().incremental).toBe(true);
  });

  it("leaves out the base's hunks in a file both changed", async () => {
    onMain({"shared.ts": shared({30: "base edit 30"})});
    mergeMain();
    commit({"shared.ts": shared({10: "pr edit 10", 30: "base edit 30", 50: "pr edit 50"})});
    await push(last);
    expect(changed("+")).toEqual(["pr edit 50"]);
    expect(changed("-")).toEqual(["line 50"]);
    expect(job().diff).not.toContain("base edit");
  });

  it("shows the base's lines as context when they sit in the same hunk", async () => {
    onMain({"shared.ts": shared({30: "base edit 30", 31: null})});
    mergeMain();
    commit({"shared.ts": shared({10: "pr edit 10", 30: "base edit 30", 31: null, 33: "pr edit 33"})});
    await push(last);
    expect(changed("+")).toEqual(["pr edit 33"]);
    expect(changed("-")).toEqual(["line 33"]);
    expect(job().diff).toContain("\n base edit 30\n");
    const added = parseDiff(job().diff)[0].chunks[0].changes.find((c) => c.type === "add") as {ln: number};
    expect(git("show", "pr:shared.ts").split("\n")[added.ln - 1]).toBe("pr edit 33");
  });

  it("follows a file the base renamed", async () => {
    git("checkout", "-q", "main");
    git("mv", "shared.ts", "moved.ts");
    commit({"moved.ts": shared({30: "base edit 30"})});
    git("checkout", "-q", "pr");
    mergeMain();
    commit({"moved.ts": shared({10: "pr edit 10", 30: "base edit 30", 50: "pr edit 50"})});
    await push(last);
    expect(scannedFiles()).toEqual(["moved.ts"]);
    expect(changed("+")).toEqual(["pr edit 50"]);
  });

  it("does not report the base's files as left out of a large PR", async () => {
    onMain({"huge.ts": `${"x".repeat(99)}\n`.repeat(12_000)});
    mergeMain();
    commit({"feature.ts": "feature 1\nfeature 2\n"});
    await push(last);
    expect(job().omittedPaths).toEqual([]);
    expect(scannedFiles()).toEqual(["feature.ts"]);
  });

  it("still shows the PR removing a line it added earlier", async () => {
    last = commit({"feature.ts": "feature 1\ncheckAuth()\n", "shared.ts": shared({10: "pr edit 10", 20: "secret"})});
    onMain({"base.ts": "eval(input)\n", "shared.ts": shared({40: null})});
    mergeMain();
    commit({"feature.ts": "feature 1\n", "shared.ts": shared({10: "pr edit 10", 40: null})});
    await push(last);
    expect(scannedFiles().sort()).toEqual(["feature.ts", "shared.ts"]);
    expect(changed("-").sort()).toEqual(["checkAuth()", "secret"]);
    expect(changed("+")).toEqual(["line 20"]);
  });
});

describe("what the merge commit itself changes", () => {
  it("scans a conflict resolution", async () => {
    onMain({"shared.ts": shared({10: "base edit 10"}), "base.ts": "eval(input)\n"});
    startMerge();
    commit({"shared.ts": shared({10: "resolved 10"})});
    await push(last);
    expect(scannedFiles()).toEqual(["shared.ts"]);
    expect(changed("+")).toEqual(["resolved 10"]);
  });

  it("scans a resolution that keeps the PR's side and drops the base's fix", async () => {
    onMain({"shared.ts": shared({10: "base fix 10"})});
    startMerge();
    commit({"shared.ts": shared({10: "pr edit 10"})});
    await push(last);
    expect(changed("-")).toEqual(["base fix 10"]);
    expect(changed("+")).toEqual(["pr edit 10"]);
  });

  it("scans a merge that throws the base's changes away", async () => {
    onMain({"other.ts": "other 1\nbase fix\n"});
    mergeMain("-s", "ours");
    await push(last);
    expect(scannedFiles()).toEqual(["other.ts"]);
    expect(changed("-")).toEqual(["base fix"]);
  });
});

describe("rewritten history", () => {
  it("scans the whole PR, and none of the base, after a rebase", async () => {
    onMain({"base.ts": "eval(input)\n"});
    git("rebase", "-q", "main");
    await push(last);
    expect(job()).toMatchObject({diff: wholePR(), incremental: false});
    expect(scannedFiles().sort()).toEqual(["feature.ts", "shared.ts"]);
  });

  it("scans the whole PR when a force-push drops the commit that was scanned", async () => {
    const fixed = commit({"feature.ts": "feature fixed\n"});
    git("reset", "-q", "--hard", last);
    await push(fixed);
    expect(job()).toMatchObject({diff: wholePR(), incremental: false});
  });

  it("scans the whole PR when the scanned commit no longer exists", async () => {
    await push("0123456789012345678901234567890123456789");
    expect(job()).toMatchObject({diff: wholePR(), incremental: false});
  });
});

it("scans an ordinary push exactly as before", async () => {
  onMain({"base.ts": "eval(input)\n"});
  const head = commit({"feature.ts": "feature 1\nfeature 2\n", "shared.ts": shared()});
  await push(last);
  expect(job()).toMatchObject({diff: git("diff", last, head), incremental: true});
});

it("refuses a diff it can't read, so the caller can scan the whole PR", () => {
  const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n one\n+two\n";
  expect(() => keepOwnChanges(diff, diff, diff)).toThrow("a.ts");
  expect(() => keepOwnChanges("<html>", diff, diff)).toThrow();
});

it("scans the whole PR when what the base brought in can't be worked out", async () => {
  onMain({"base.ts": "eval(input)\n"});
  mergeMain();
  mockRequest.mockImplementation(async (route, params) => {
    if (params.basehead?.startsWith(sha("main"))) throw Object.assign(new Error("Server Error"), {status: 500});
    return fakeGitHub(route, params);
  });
  await push(last);
  expect(job()).toMatchObject({diff: wholePR(), incremental: false});
});
