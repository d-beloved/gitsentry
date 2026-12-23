// Covers check resolution for skipped PRs; scanning is covered in scanWorker.test.ts.
jest.mock("../../lib/github", () => ({
  getDiff: jest.fn(),
  getIncrementalDiff: jest.fn(),
  // An ordinary push: the last commit is in the PR's history, and the base has not moved.
  getMergeBase: jest.fn(async (_repo: string, a: string) => (a === "last111" ? "last111" : "fork000")),
  getPullRequest: jest.fn(async () => ({headSha: "abc1234", baseSha: "base000"})),
  postBotPRSkipComment: jest.fn().mockResolvedValue(undefined),
  postSyncSkipComment: jest.fn().mockResolvedValue(undefined),
  postSubscriptionPausedComment: jest.fn().mockResolvedValue(1),
  postCheckRun: jest.fn().mockResolvedValue(undefined),
  postSkippedCheckRun: jest.fn().mockResolvedValue(undefined),
  postIncompleteCheckRun: jest.fn().mockResolvedValue(undefined),
  postCheckProgress: jest.fn().mockResolvedValue(undefined),
  hasRequiredCheck: jest.requireActual("../../lib/github").hasRequiredCheck,
}));
jest.mock("../../db/queries", () => ({
  saveScan: jest.fn().mockResolvedValue({id: "scan-1", repo_id: "repo-1"}),
  updateScanStatus: jest.fn().mockResolvedValue(true),
  getOrgByInstallationId: jest.fn(),
  scanExistsForCommit: jest.fn().mockResolvedValue(false),
  getLastPRScanResult: jest.fn().mockResolvedValue(null),
  getOpenPRFindings: jest.fn().mockResolvedValue([]),
  getUnreadPaths: jest.fn().mockResolvedValue([]),
  getScanSettings: jest.fn(),
  getPreviousPRCommentId: jest.fn().mockResolvedValue(null),
  updateScanCommentId: jest.fn().mockResolvedValue(undefined),
  getRepoIdByFullName: jest.fn().mockResolvedValue("repo-1"),
  claimWebhookKey: jest.fn().mockResolvedValue(true),
  releaseWebhookKey: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/queue", () => ({
  dispatchScan: jest.fn(),
}));
jest.mock("../../lib/settle", () => ({
  deferScan: jest.fn().mockResolvedValue(false),
  settleSeconds: jest.fn(() => 120),
}));

import { handlePR } from "../pullRequest";
import { getDiff, getIncrementalDiff, postCheckRun, postSkippedCheckRun, postIncompleteCheckRun, postCheckProgress } from "../../lib/github";
import { getOrgByInstallationId, getLastPRScanResult, getOpenPRFindings, getUnreadPaths, getScanSettings, scanExistsForCommit, saveScan, claimWebhookKey, releaseWebhookKey } from "../../db/queries";
import { dispatchScan } from "../../lib/queue";
import { deferScan } from "../../lib/settle";
import { DEFAULT_SCAN_SETTINGS } from "../../lib/repoSettings";

const PRO = {id: "org-1", plan: "pro", subscription_status: "active"};
const FREE = {id: "org-1", plan: "free", subscription_status: "active"};

const CODE_DIFF = [
  "diff --git a/src/api.ts b/src/api.ts",
  "index 111..222 100644",
  "--- a/src/api.ts",
  "+++ b/src/api.ts",
  "@@ -1,2 +1,3 @@",
  " const x = 1;",
  "+const token = req.query.token;",
].join("\n");

const LOCKFILE_DIFF = [
  "diff --git a/yarn.lock b/yarn.lock",
  "index 111..222 100644",
  "--- a/yarn.lock",
  "+++ b/yarn.lock",
  "@@ -1,2 +1,3 @@",
  " lodash@^4.0.0:",
  '+  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz"',
].join("\n");

function payload(over: {login?: string; type?: string; title?: string; ref?: string; action?: string; private?: boolean; draft?: boolean; base?: string; labels?: string[]} = {}): Record<string, unknown> {
  return {
    action: over.action ?? "opened",
    pull_request: {
      number: 7,
      draft: over.draft ?? false,
      title: over.title ?? "Add token check",
      user: {login: over.login ?? "dev", type: over.type ?? "User"},
      head: {sha: "abc1234", ref: over.ref ?? "feat/x"},
      base: {ref: over.base ?? "main"},
      labels: (over.labels ?? []).map((name) => ({name})),
    },
    repository: {
      id: 555,
      full_name: "acme/app",
      private: over.private ?? false,
      owner: {id: 1, login: "acme", avatar_url: null},
    },
    installation: {id: 42},
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  (scanExistsForCommit as jest.Mock).mockResolvedValue(false);
  (getOrgByInstallationId as jest.Mock).mockResolvedValue(PRO);
  (getDiff as jest.Mock).mockResolvedValue(CODE_DIFF);
  (getScanSettings as jest.Mock).mockResolvedValue(DEFAULT_SCAN_SETTINGS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

// The check run is posted from a floating async IIFE; let it drain.
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("handlePR — showing the check before the result", () => {
  it("shows a held push as waiting, before anything is held or scanned", async () => {
    (deferScan as jest.Mock).mockImplementationOnce(async () => {
      expect(postCheckProgress).toHaveBeenCalledWith("acme/app", "abc1234", 42, "settling");
      return true;
    });
    await handlePR(payload({action: "synchronize"}));
    expect(deferScan).toHaveBeenCalled();
    expect(dispatchScan).not.toHaveBeenCalled();
  });

  it("shows a new PR as starting, and still scans it when GitHub refuses the check", async () => {
    (postCheckProgress as jest.Mock).mockRejectedValueOnce(new Error("down"));
    await handlePR(payload());
    expect(postCheckProgress).toHaveBeenCalledWith("acme/app", "abc1234", 42, "starting");
    expect(dispatchScan).toHaveBeenCalled();
  });

  it("shows nothing on plans without the check, or on drafts", async () => {
    await handlePR(payload({draft: true}));
    (getOrgByInstallationId as jest.Mock).mockResolvedValue(FREE);
    await handlePR(payload());
    expect(postCheckProgress).not.toHaveBeenCalled();
  });
});

describe("handlePR — releasing a required check on skips", () => {
  it("releases the check for a dependency-bot PR on a Pro repo", async () => {
    await handlePR(payload({login: "dependabot[bot]", type: "Bot"}));
    await flush();

    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "dependency_bot");
  });

  it("posts nothing for a dependency-bot PR on a free repo, which has no required check", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue(FREE);

    await handlePR(payload({login: "dependabot[bot]", type: "Bot"}));
    await flush();

    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("releases the check for a release-automation PR", async () => {
    await handlePR(payload({login: "release-please[bot]", type: "Bot", title: "chore(main): release 1.2.0"}));
    await flush();

    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "release_automation");
  });

  it("releases the check for a lockfile-only diff", async () => {
    (getDiff as jest.Mock).mockResolvedValue(LOCKFILE_DIFF);

    await handlePR(payload());
    await flush();

    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "no_scannable_changes");
  });

  it("releases the check when there is no diff at all", async () => {
    (getDiff as jest.Mock).mockResolvedValue("");

    await handlePR(payload());
    await flush();

    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "no_scannable_changes");
  });

  it("releases the check on a private repo whose subscription lapsed", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "free", subscription_status: "past_due",
    });

    await handlePR(payload({private: true}));
    await flush();

    expect(postSkippedCheckRun).toHaveBeenCalledWith(
      "acme/app", "abc1234", 42, "subscription_inactive",
    );
  });

  it("posts nothing on a redelivered webhook — the first delivery already reported", async () => {
    (scanExistsForCommit as jest.Mock).mockResolvedValue(true);

    await handlePR(payload({login: "dependabot[bot]", type: "Bot"}));
    await flush();

    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("scans a normal PR and leaves the check to the scan", async () => {
    await handlePR(payload());
    await flush();

    expect(dispatchScan).toHaveBeenCalled();
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("does not let a GitHub failure escape the webhook", async () => {
    (postSkippedCheckRun as jest.Mock).mockRejectedValue(new Error("403 forbidden"));

    await expect(
      handlePR(payload({login: "dependabot[bot]", type: "Bot"})),
    ).resolves.toBeUndefined();
    await flush();
  });
});

describe("handlePR — resolving the check when setup throws", () => {
  it("completes the required check when the diff fetch throws", async () => {
    (getDiff as jest.Mock).mockRejectedValue(new Error("502 bad gateway"));

    await expect(handlePR(payload())).rejects.toThrow("502 bad gateway");
    await flush();

    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postIncompleteCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, false);
  });

  it("completes the required check when saving the scan row throws", async () => {
    (saveScan as jest.Mock).mockRejectedValueOnce(new Error("db down"));

    await expect(handlePR(payload())).rejects.toThrow("db down");
    await flush();

    expect(postIncompleteCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, false);
  });

  it("posts nothing for a free org, which has no required check", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue(FREE);
    (getDiff as jest.Mock).mockRejectedValue(new Error("502 bad gateway"));

    await expect(handlePR(payload())).rejects.toThrow();
    await flush();

    expect(postIncompleteCheckRun).not.toHaveBeenCalled();
  });
});

describe("handlePR — concurrent deliveries for one commit", () => {
  it("scans once when a second delivery loses the commit claim", async () => {
    (claimWebhookKey as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await handlePR(payload());
    await handlePR(payload());
    await flush();

    expect(saveScan).toHaveBeenCalledTimes(1);
    expect(dispatchScan).toHaveBeenCalledTimes(1);
  });

  it("frees the commit claim when setup throws, so a redelivery can retry", async () => {
    (getDiff as jest.Mock).mockRejectedValue(new Error("502 bad gateway"));

    await expect(handlePR(payload())).rejects.toThrow();

    const key = (claimWebhookKey as jest.Mock).mock.calls[0][0];
    expect(key).toMatch(/^pr-commit:.+:abc1234$/);
    expect(releaseWebhookKey).toHaveBeenCalledWith(key);
  });
});

describe("handlePR — pushes to an open PR", () => {
  const push = () => payload({action: "synchronize"});

  beforeEach(() => {
    (deferScan as jest.Mock).mockResolvedValue(false);
    (getLastPRScanResult as jest.Mock).mockResolvedValue({findingsCount: 0, commitSha: "last111"});
    (getIncrementalDiff as jest.Mock).mockResolvedValue(CODE_DIFF);
  });

  it("holds a push instead of scanning it at once", async () => {
    (deferScan as jest.Mock).mockResolvedValue(true);
    await handlePR(push());
    expect(deferScan).toHaveBeenCalledWith(expect.objectContaining({prNumber: 7, headSha: "abc1234"}));
    expect(saveScan).not.toHaveBeenCalled();
  });

  it("never holds a newly opened PR", async () => {
    await handlePR(payload());
    expect(deferScan).not.toHaveBeenCalled();
    expect(dispatchScan).toHaveBeenCalled();
  });

  it("scans everything since the last scanned commit, so grouped pushes are all covered", async () => {
    await handlePR(push());
    expect(getIncrementalDiff).toHaveBeenCalledWith("acme/app", "last111", "abc1234", 42);
    expect((dispatchScan as jest.Mock).mock.calls[0][0]).toMatchObject({incremental: true});
  });

  it.each([
    ["no scan of this PR has a result", () => (getLastPRScanResult as jest.Mock).mockResolvedValue(null)],
    ["the old commit is gone", () => (getIncrementalDiff as jest.Mock).mockRejectedValue(new Error("404"))],
  ])("scans the whole PR when %s", async (_why, arrange) => {
    arrange();
    await handlePR(push());
    expect(getDiff).toHaveBeenCalled();
    expect((dispatchScan as jest.Mock).mock.calls[0][0]).toMatchObject({incremental: false});
  });
});

describe("handlePR — a push with nothing to scan", () => {
  const push = () => payload({action: "synchronize"});
  const issue = {severity: "high", file_path: "src/api.ts"};

  beforeEach(() => {
    (deferScan as jest.Mock).mockResolvedValue(false);
    (getLastPRScanResult as jest.Mock).mockResolvedValue({findingsCount: 1, commitSha: "last111"});
    (getIncrementalDiff as jest.Mock).mockResolvedValue(LOCKFILE_DIFF);
    (getOpenPRFindings as jest.Mock).mockResolvedValue([]);
    (getUnreadPaths as jest.Mock).mockResolvedValue([]);
  });

  it("keeps the check failing while earlier issues are open", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([issue]);
    await handlePR(push());
    await flush();
    expect(postCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", [], [issue], 42, undefined, "any");
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("still names files an earlier scan could not read", async () => {
    (getUnreadPaths as jest.Mock).mockResolvedValue(["src/big.ts"]);
    await handlePR(push());
    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toMatchObject({unreadPaths: ["src/big.ts"]});
  });

  it("is neutral when nothing is open", async () => {
    await handlePR(push());
    await flush();
    expect(postCheckRun).not.toHaveBeenCalled();
    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "no_scannable_changes");
  });

  it("does not clear the check when open issues can't be looked up", async () => {
    (getOpenPRFindings as jest.Mock).mockRejectedValue(new Error("db down"));
    await expect(handlePR(push())).rejects.toThrow("db down");
    await flush();
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
    expect(postIncompleteCheckRun).toHaveBeenCalled();
  });
});

describe("handlePR — drafts", () => {
  beforeEach(() => {
    (deferScan as jest.Mock).mockResolvedValue(true);
    (getLastPRScanResult as jest.Mock).mockResolvedValue(null);
  });

  it.each(["opened", "synchronize", "reopened"])("does nothing on %s, and leaves the commit unclaimed", async (action) => {
    await handlePR(payload({action, draft: true}));
    await flush();
    expect(claimWebhookKey).not.toHaveBeenCalled();
    expect(saveScan).not.toHaveBeenCalled();
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("scans the whole PR at once when it is marked ready", async () => {
    await handlePR(payload({action: "ready_for_review"}));
    expect(deferScan).not.toHaveBeenCalled();
    expect(getDiff).toHaveBeenCalled();
    expect(dispatchScan).toHaveBeenCalledTimes(1);
  });

  it("scans only what is new when an earlier commit already has a result", async () => {
    (getLastPRScanResult as jest.Mock).mockResolvedValue({findingsCount: 1, commitSha: "last111"});
    (getIncrementalDiff as jest.Mock).mockResolvedValue(CODE_DIFF);
    await handlePR(payload({action: "ready_for_review"}));
    expect(getIncrementalDiff).toHaveBeenCalledWith("acme/app", "last111", "abc1234", 42);
  });
});

describe("handlePR — repo skip rules", () => {
  const OPEN = {id: "f1", severity: "high", category: "xss", file_path: "src/api.ts", line_number: 1};
  beforeEach(() => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([]);
    (getScanSettings as jest.Mock).mockResolvedValue({
      ...DEFAULT_SCAN_SETTINGS, skipTargetBranches: ["release/*"], skipLabels: ["No Scan"],
    });
  });

  it.each([
    ["target branch", {base: "release/1.2"}, "skipped_branch"],
    ["label, ignoring case", {labels: ["no scan"]}, "skipped_label"],
  ])("skips by %s and frees the commit for a later scan", async (_name, over, reason) => {
    await handlePR(payload(over));
    await flush();

    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, reason);
    expect(releaseWebhookKey).toHaveBeenCalledWith("pr-commit:555:abc1234");
  });

  it("scans a PR that matches no rule", async () => {
    await handlePR(payload({labels: ["bug"]}));
    expect(dispatchScan).toHaveBeenCalledTimes(1);
  });

  it("keeps the check failing when the skipped PR already has open issues", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([OPEN]);

    await handlePR(payload({labels: ["no scan"], action: "synchronize"}));
    await flush();

    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([OPEN]);
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("scans once the skip label is removed, and ignores other labels", async () => {
    await handlePR({...payload({action: "unlabeled"}), label: {name: "bug"}});
    expect(dispatchScan).not.toHaveBeenCalled();

    await handlePR({...payload({action: "unlabeled"}), label: {name: "no scan"}});
    expect(dispatchScan).toHaveBeenCalledTimes(1);
  });

  it("scans when the PR is moved off a skipped branch, but not on a title edit", async () => {
    await handlePR({...payload({action: "edited"}), changes: {title: {from: "x"}}});
    expect(dispatchScan).not.toHaveBeenCalled();

    await handlePR({...payload({action: "edited"}), changes: {base: {ref: {from: "release/1.2"}}}});
    expect(dispatchScan).toHaveBeenCalledTimes(1);
  });
});
