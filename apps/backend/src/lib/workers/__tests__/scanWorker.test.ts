import type { ScanJobData } from "../../../../../../packages/scanner-contract/types";

jest.mock("../../ai", () => ({
  analyzeCode: jest.fn(),
}));
jest.mock("../../github", () => ({
  postPRReview: jest.fn().mockResolvedValue(123),
  postCommitComment: jest.fn().mockResolvedValue(undefined),
  postCheckRun: jest.fn().mockResolvedValue(undefined),
  postUpgradeComment: jest.fn().mockResolvedValue(undefined),
  postSkippedCheckRun: jest.fn().mockResolvedValue(undefined),
  postIncompleteCheckRun: jest.fn().mockResolvedValue(undefined),
  postSubscriptionPausedComment: jest.fn().mockResolvedValue(456),
  postCheckProgress: jest.fn().mockResolvedValue(undefined),
  // Real implementation: the check-run tests assert which orgs it admits.
  hasRequiredCheck: jest.requireActual("../../github").hasRequiredCheck,
}));
jest.mock("../../branchProtection", () => ({protectRepo: jest.fn().mockResolvedValue(undefined)}));
jest.mock("../../securityContext", () => ({
  resolveSecurityContext: jest.fn().mockResolvedValue({ repoSecurityContext: "", classification: undefined }),
}));
jest.mock("../../notifier", () => ({
  notifyIfNeeded: jest.fn().mockResolvedValue(undefined),
  notifyScanFailure: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../quotaAlert", () => ({
  warnIfQuotaLow: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../../db/queries", () => ({
  saveFindings: jest.fn().mockResolvedValue([]),
  // false = reaped row, which stops a second refund/notify.
  updateScanStatus: jest.fn().mockResolvedValue(true),
  getOrgByRepoId: jest.fn(),
  tryClaimScan: jest.fn(),
  getPreviousPRCommentId: jest.fn().mockResolvedValue(null),
  getOpenPRFindings: jest.fn().mockResolvedValue([]),
  getFindingRefs: jest.fn().mockResolvedValue(new Map()),
  getUnreadPaths: jest.fn().mockResolvedValue([]),
  saveUnreadPaths: jest.fn().mockResolvedValue(undefined),
  recordScannedChanges: jest.fn().mockResolvedValue(undefined),
  findScannedChanges: jest.fn().mockResolvedValue(null),
  getScannedChangesByScan: jest.fn().mockResolvedValue([]),
  getFindingsInFiles: jest.fn().mockResolvedValue([]),
  saveInheritedFindings: jest.fn(async (_s: string, _r: string, issues: object[]) =>
    issues.map((i, n) => ({...i, id: `inherited-${n}`})),
  ),
  updateScanCommentId: jest.fn().mockResolvedValue(undefined),
  recordFailedAiUsage: jest.fn(),
  recordAiUsage: jest.fn().mockResolvedValue(undefined),
  scanQuotaAlreadyClaimed: jest.fn().mockResolvedValue(false),
  markScanQuotaClaimed: jest.fn().mockResolvedValue(undefined),
  refundScanSlot: jest.fn().mockResolvedValue(undefined),
  markScanStarted: jest.fn().mockResolvedValue(true),
  getScanRefundState: jest.fn().mockResolvedValue({quotaClaimed: false, creditRefunded: false}),
  getScanSettings: jest.fn(),
  markScanCreditRefunded: jest.fn().mockResolvedValue(undefined),
}));

import { processScanJob } from "../scanWorker";
import { analyzeCode } from "../../ai";
import { warnIfQuotaLow } from "../../quotaAlert";
import {
  updateScanStatus,
  getOrgByRepoId,
  tryClaimScan,
  refundScanSlot,
  scanQuotaAlreadyClaimed,
  markScanStarted,
  getScanRefundState,
  getPreviousPRCommentId,
  getOpenPRFindings,
  saveFindings,
  getFindingRefs,
  getUnreadPaths,
  saveUnreadPaths,
  recordScannedChanges,
  findScannedChanges,
  getFindingsInFiles,
  saveInheritedFindings,
  getScanSettings,
  markScanCreditRefunded,
} from "../../../db/queries";
import {protectRepo} from "../../branchProtection";
import {
  postPRReview,
  postCheckRun,
  postSkippedCheckRun,
  postIncompleteCheckRun,
  postSubscriptionPausedComment,
  postCheckProgress,
} from "../../github";
import { notifyScanFailure, notifyIfNeeded } from "../../notifier";
import { DEFAULT_SCAN_SETTINGS } from "../../repoSettings";

const baseJob: ScanJobData = {
  scanId: "scan-1",
  repoId: "repo-1",
  repoFullName: "acme/app",
  diff: "diff --git a/x b/x\n+const a = 1;",
  context: { repo: "acme/app", branch: "feat", triggerType: "pull_request", author: "dev" },
  installationId: 42,
  prNumber: 7,
  commitSha: "abc1234",
  branch: "feat",
  triggerType: "pull_request",
  quotaAlreadyClaimed: false,
} as ScanJobData;

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps implementations, so reset overridden defaults.
  (markScanStarted as jest.Mock).mockResolvedValue(true);
  (updateScanStatus as jest.Mock).mockResolvedValue(true);
  (scanQuotaAlreadyClaimed as jest.Mock).mockResolvedValue(false);
  (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: false, creditRefunded: false});
  (getPreviousPRCommentId as jest.Mock).mockResolvedValue(null);
  (getOpenPRFindings as jest.Mock).mockResolvedValue([]);
  (getScanSettings as jest.Mock).mockResolvedValue(DEFAULT_SCAN_SETTINGS);
});

describe("processScanJob — scan outcomes", () => {
  it("skips (not fails) when the subscription has lapsed, without claiming a credit", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "free", subscription_status: "canceled", scan_month: "2026-07",
    });

    await processScanJob(baseJob);

    expect(tryClaimScan).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenCalledWith(
      "scan-1", [], 0, "skipped", { failureReason: "subscription_inactive" },
    );
  });

  it("skips with quota_exceeded when the monthly limit is reached", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "free", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(false);

    await processScanJob(baseJob);

    expect(updateScanStatus).toHaveBeenCalledWith(
      "scan-1", [], 0, "skipped", { failureReason: "quota_exceeded" },
    );
    expect(warnIfQuotaLow).not.toHaveBeenCalled();
  });

  it("checks for a quota warning once a scan is counted", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);

    await processScanJob(baseJob).catch(() => undefined);

    expect(warnIfQuotaLow).toHaveBeenCalledTimes(1);
    expect(warnIfQuotaLow).toHaveBeenCalledWith("org-1", 50, "starter");
  });

  it("refunds the credit and notifies when the pipeline errors after claiming a slot", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (scanQuotaAlreadyClaimed as jest.Mock).mockResolvedValue(false);
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: false});
    (analyzeCode as jest.Mock).mockRejectedValue(new Error("provider exploded"));

    await expect(processScanJob(baseJob)).rejects.toThrow("provider exploded");

    expect(refundScanSlot).toHaveBeenCalledWith("org-1", "starter", "2026-07", false);
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [], expect.any(Number), "failed",
      { failureReason: "pipeline_error", creditRefunded: true, errorDetail: expect.stringContaining("provider exploded") },
    );
    expect(notifyScanFailure).toHaveBeenCalledWith("repo-1", "acme/app", "pipeline_error", true, "scan-1");
  });

  it("marks a clean scan complete and never touches refunds", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], summary: "clean", tokens_in: 10, tokens_out: 5, model_name: "test-model", coverage: null,
    });

    await processScanJob(baseJob);

    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(notifyScanFailure).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [], expect.any(Number), "complete",
      { tokensIn: 10, tokensOut: 5, modelName: "test-model", examinedPaths: [] },
    );
  });
});

describe("processScanJob — reaped scans", () => {
  it("abandons the job without scanning when the reaper already closed the row", async () => {
    (markScanStarted as jest.Mock).mockResolvedValue(false);

    await expect(processScanJob(baseJob)).resolves.toBeUndefined();

    // No throw either, which would send it back through Bull's retry.
    expect(analyzeCode).not.toHaveBeenCalled();
    expect(updateScanStatus).not.toHaveBeenCalled();
    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(notifyScanFailure).not.toHaveBeenCalled();
  });

  it("does not refund when the failing row was reaped mid-run", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: false});
    (analyzeCode as jest.Mock).mockRejectedValue(new Error("provider exploded"));
    (updateScanStatus as jest.Mock).mockResolvedValue(false);

    await expect(processScanJob(baseJob)).rejects.toThrow("provider exploded");

    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(notifyScanFailure).not.toHaveBeenCalled();
  });
});

describe("processScanJob — refund is once per claimed slot", () => {
  beforeEach(() => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (analyzeCode as jest.Mock).mockRejectedValue(new Error("provider exploded"));
  });

  it("does not refund again on a Bull retry of an already-refunded scan", async () => {
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: true});

    await expect(processScanJob(baseJob)).rejects.toThrow("provider exploded");

    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [], expect.any(Number), "failed",
      expect.objectContaining({ creditRefunded: false }),
    );
  });

  it("holds the slot when another attempt is still coming", async () => {
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: false});

    await expect(
      processScanJob(baseJob, { isFinalAttempt: () => false }),
    ).rejects.toThrow("provider exploded");

    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(notifyScanFailure).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [], expect.any(Number), "failed",
      expect.objectContaining({ creditRefunded: false }),
    );
  });

  it("refunds once the last attempt fails", async () => {
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: false});

    await expect(
      processScanJob(baseJob, { isFinalAttempt: () => true }),
    ).rejects.toThrow("provider exploded");

    expect(refundScanSlot).toHaveBeenCalledWith("org-1", "starter", "2026-07", false);
    expect(notifyScanFailure).toHaveBeenCalled();
  });

  it("still refunds a caller-claimed slot, which never sets quota_claimed on the row", async () => {
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: false, creditRefunded: false});

    await expect(
      processScanJob({ ...baseJob, quotaAlreadyClaimed: true }),
    ).rejects.toThrow("provider exploded");

    expect(refundScanSlot).toHaveBeenCalledWith("org-1", "starter", "2026-07", false);
  });
});

// A `synchronize` scan reads only the incremental diff; its blind spot must
// never read as an all-clear.
describe("processScanJob — findings from earlier commits", () => {
  const incrementalDiff = [
    "diff --git a/src/x.ts b/src/x.ts",
    "index 1111111..2222222 100644",
    "--- a/src/x.ts",
    "+++ b/src/x.ts",
    "@@ -1 +1,2 @@",
    " const a = 1;",
    "+const b = 2;",
    "",
  ].join("\n");

  const openHigh = {
    id: "finding-1",
    severity: "high",
    category: "missing_auth",
    file_path: "api/rebuild.ts",
    line_number: 28,
    code_snippet: null,
    description: "Unauthenticated rebuild trigger",
    fix_suggestion: "Require the shared secret",
  };

  const syncJob = { ...baseJob, diff: incrementalDiff };

  beforeEach(() => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "pro", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], summary: "clean", tokens_in: 1, tokens_out: 1, model_name: "m", coverage: null,
    });
    (getPreviousPRCommentId as jest.Mock).mockResolvedValue({commentId: 999, hadFindings: true});
  });

  it("reprints an open finding the scan never re-read instead of reporting clean", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([openHigh]);

    await processScanJob(syncJob);

    expect(postPRReview).toHaveBeenCalledTimes(1);
    // 4th arg is `carried`.
    expect((postPRReview as jest.Mock).mock.calls[0][3]).toEqual([openHigh]);
  });

  it("keeps the Pro check run red while a carried finding stands", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([openHigh]);

    await processScanJob(syncJob);

    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([openHigh]);
  });

  it("supersedes only the files it actually examined", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([openHigh]);

    await processScanJob(syncJob);

    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [], expect.any(Number), "complete",
      expect.objectContaining({ examinedPaths: ["src/x.ts"] }),
    );
  });

  it("lets a finding go once a commit touches the file it lives in", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([
      { ...openHigh, file_path: "src/x.ts" },
    ]);

    await processScanJob(syncJob);

    expect((postPRReview as jest.Mock).mock.calls[0][3]).toEqual([]);
    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([]);
  });

  it("still skips the redundant update when nothing is open and the comment is already clean", async () => {
    (getPreviousPRCommentId as jest.Mock).mockResolvedValue({commentId: 999, hadFindings: false});
    (getOpenPRFindings as jest.Mock).mockResolvedValue([]);

    await processScanJob(syncJob);

    expect(postPRReview).not.toHaveBeenCalled();
  });

  it("updates a comment that is showing carried findings once they are gone", async () => {
    // hadFindings is false but the comment was showing a carried finding.
    (getPreviousPRCommentId as jest.Mock).mockResolvedValue({commentId: 999, hadFindings: false});
    (getOpenPRFindings as jest.Mock).mockResolvedValue([
      { ...openHigh, file_path: "src/x.ts" },
    ]);

    await processScanJob(syncJob);

    expect(postPRReview).toHaveBeenCalledTimes(1);
    expect((postPRReview as jest.Mock).mock.calls[0][3]).toEqual([]);
  });
});

// Benign skips resolve a required check so the PR can merge; a failed scan holds it.
describe("processScanJob — required check resolution", () => {
  const PRO = {
    id: "org-1", plan: "pro", subscription_status: "active", scan_month: "2026-07",
  };

  // The paused comment is posted from a floating async IIFE; let it drain.
  const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

  it("releases the check when a Pro org is out of scans", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO);
    (tryClaimScan as jest.Mock).mockResolvedValue(false);

    await processScanJob(baseJob);

    expect(postSkippedCheckRun).toHaveBeenCalledWith(
      "acme/app", "abc1234", 42, "quota_exceeded", { plan: "pro", limit: 300 },
    );
  });

  it("posts nothing for a free org out of scans — no required check exists to release", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "free", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(false);

    await processScanJob(baseJob);

    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("releases the check and says so on the PR when the subscription has lapsed", async () => {
    // plan is "free" after lapse, but our branch protection may remain.
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "free", subscription_status: "canceled", scan_month: "2026-07",
    });

    await processScanJob(baseJob);
    await flush();

    expect(postSkippedCheckRun).toHaveBeenCalledWith(
      "acme/app", "abc1234", 42, "subscription_inactive", undefined,
    );
    expect(postSubscriptionPausedComment).toHaveBeenCalledWith("acme/app", 7, 42, null);
  });

  it("releases the check when the installation has no org record", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(null);

    await processScanJob(baseJob);

    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "no_org");
  });

  it("holds the check with a red result when the scan itself failed", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO);
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (getScanRefundState as jest.Mock).mockResolvedValue({quotaClaimed: true, creditRefunded: false});
    (analyzeCode as jest.Mock).mockRejectedValue(new Error("provider exploded"));

    await expect(processScanJob(baseJob)).rejects.toThrow("provider exploded");

    expect(postIncompleteCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, true);
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("waits for the last attempt before posting a red check", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO);
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (analyzeCode as jest.Mock).mockRejectedValue(new Error("transient"));

    await expect(
      processScanJob(baseJob, { isFinalAttempt: () => false }),
    ).rejects.toThrow("transient");

    expect(postIncompleteCheckRun).not.toHaveBeenCalled();
  });

  it("posts no check run for a push scan, which never had one", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO);
    (tryClaimScan as jest.Mock).mockResolvedValue(false);

    await processScanJob({ ...baseJob, prNumber: null, triggerType: "push_main" } as ScanJobData);

    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });
});

describe("processScanJob — issues already on record", () => {
  const issue = (over: Record<string, unknown>) => ({
    severity: "high", category: "sql_injection", file_path: "src/db.ts", line_number: 10,
    code_snippet: "db.query(sql)", description: "d", fix_suggestion: "f", ...over,
  });

  beforeEach(() => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
  });

  it("keeps an inherited dismissal off the PR and out of alerts, and alerts only new issues", async () => {
    const fresh = issue({id: "f-new"});
    const dupe = issue({id: "f-dupe", file_path: "src/a.ts", duplicate_of: "f-pr3"});
    const dismissed = issue({id: "f-fp", file_path: "src/b.ts", duplicate_of: "f-old", is_false_positive: true});
    (analyzeCode as jest.Mock).mockResolvedValue({issues: [fresh, dupe, dismissed], summary: "s"});
    (saveFindings as jest.Mock).mockResolvedValue([fresh, dupe, dismissed]);

    await processScanJob(baseJob);

    const posted = (postPRReview as jest.Mock).mock.calls[0][2];
    expect(posted.map((f: {id: string}) => f.id)).toEqual(["f-new", "f-dupe"]);
    expect(notifyIfNeeded).toHaveBeenCalledWith(
      "repo-1", "acme/app", [fresh], "pull_request", "feat", "scan-1",
    );
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [fresh, dupe], expect.any(Number), "complete", expect.anything(),
    );
  });

  it("completes the scan when the alert fails, since the review is already posted", async () => {
    const fresh = issue({id: "f-new"});
    (analyzeCode as jest.Mock).mockResolvedValue({issues: [fresh], summary: "s"});
    (saveFindings as jest.Mock).mockResolvedValue([fresh]);
    (notifyIfNeeded as jest.Mock).mockRejectedValueOnce(new Error("slack timed out"));
    const logged = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(processScanJob(baseJob)).resolves.toBeUndefined();
    logged.mockRestore();

    expect(refundScanSlot).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenLastCalledWith(
      "scan-1", [fresh], expect.any(Number), "complete", expect.anything(),
    );
  });

  it("sends no alert when every issue was already on record", async () => {
    const dupe = issue({id: "f-dupe", duplicate_of: "f-pr3"});
    (analyzeCode as jest.Mock).mockResolvedValue({issues: [dupe], summary: "s"});
    (saveFindings as jest.Mock).mockResolvedValue([dupe]);

    await processScanJob(baseJob);

    expect(notifyIfNeeded).not.toHaveBeenCalled();
    expect(postPRReview).toHaveBeenCalled();
  });

  it("tells the PR comment which other PR already lists each duplicate", async () => {
    const dupe = issue({id: "f-dupe", duplicate_of: "f-pr3"});
    const own = issue({id: "f-own", duplicate_of: "f-mine"});
    (analyzeCode as jest.Mock).mockResolvedValue({issues: [dupe, own], summary: "s"});
    (saveFindings as jest.Mock).mockResolvedValue([dupe, own]);
    (getFindingRefs as jest.Mock).mockResolvedValue(new Map([
      ["f-pr3", {trigger_type: "pull_request", trigger_ref: "3"}],
      ["f-mine", {trigger_type: "pull_request", trigger_ref: "7"}],
    ]));

    await processScanJob(baseJob);

    const trackedIn = (postPRReview as jest.Mock).mock.calls[0][9];
    expect([...trackedIn]).toEqual([["f-pr3", "PR #3"]]);
  });
});

describe("processScanJob — merge block", () => {
  it("goes on the shared branches, never the PR's own, and shows the scan running before its result", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      id: "org-1", plan: "pro", subscription_status: "active", scan_month: "2026-07",
    });
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], tokensIn: 1, tokensOut: 1, modelName: "test-model",
    });

    await processScanJob(baseJob);
    await new Promise(setImmediate);

    expect(protectRepo).toHaveBeenCalledWith("acme/app", 42);
    expect((postCheckProgress as jest.Mock).mock.calls[0].slice(2)).toEqual([42, "scanning"]);
    expect((postCheckProgress as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan((postCheckRun as jest.Mock).mock.invocationCallOrder[0]);
  });
});

const CODE_DIFF = [
  "diff --git a/src/api.ts b/src/api.ts",
  "--- a/src/api.ts",
  "+++ b/src/api.ts",
  "@@ -1,1 +1,2 @@",
  " const x = 1;",
  "+const token = req.query.token;",
].join("\n");

const openIssue = (over: object = {}) => ({
  id: "f-1", severity: "high", category: "xss", file_path: "src/api.ts", line_number: 2,
  code_snippet: null, description: "d", fix_suggestion: "f", ...over,
});

const PRO_ORG = {id: "org-1", plan: "pro", subscription_status: "active", scan_month: "2026-07"};

describe("processScanJob — changes an earlier scan already read", () => {
  const job = {...baseJob, diff: CODE_DIFF} as ScanJobData;
  const alreadyRead = (_repo: string, prints: string[]) =>
    Promise.resolve(
      prints.map((fingerprint) => ({
        fingerprint, scan_id: "old", file_path: "src/api.ts", created_at: "2026-01-01T00:00:00Z",
      })),
    );

  beforeEach(() => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO_ORG);
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (findScannedChanges as jest.Mock).mockImplementation(alreadyRead);
    (getFindingsInFiles as jest.Mock).mockResolvedValue([]);
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], summary: "clean", model_name: "m", paths_read: ["src/api.ts"], paths_unread: [],
    });
  });
  afterEach(() => {
    (findScannedChanges as jest.Mock).mockResolvedValue(null);
  });

  it("charges nothing, runs no scan, and still posts the check", async () => {
    await processScanJob(job);

    expect(tryClaimScan).not.toHaveBeenCalled();
    expect(analyzeCode).not.toHaveBeenCalled();
    expect(updateScanStatus).toHaveBeenCalledWith(
      "scan-1", [], 0, "skipped", {failureReason: "already_scanned"},
    );
    expect(postCheckRun).toHaveBeenCalledTimes(1);
  });

  it("turns the check red for an issue still open where the code was first scanned", async () => {
    (getFindingsInFiles as jest.Mock).mockResolvedValue([openIssue({scan_id: "old"})]);

    await processScanJob(job);

    expect(saveInheritedFindings).toHaveBeenCalledWith(
      "scan-1", "repo-1", [expect.objectContaining({duplicate_of: "f-1"})],
    );
    expect((postCheckRun as jest.Mock).mock.calls[0][2]).toHaveLength(1);
    expect((postPRReview as jest.Mock).mock.calls[0][2]).toHaveLength(1);
  });

  it.each([
    ["a person asked for the scan", {requestedByUser: true}],
    ["the slot was claimed up front", {quotaAlreadyClaimed: true}],
    ["part of the diff was left out", {omittedPaths: ["src/huge.ts"]}],
    ["it is not a PR scan", {prNumber: undefined}],
  ])("scans anyway when %s", async (_why, over) => {
    await processScanJob({...job, ...over} as ScanJobData);
    expect(analyzeCode).toHaveBeenCalled();
  });

  it("scans and charges as usual when the lookup fails", async () => {
    (findScannedChanges as jest.Mock).mockRejectedValue(new Error("relation does not exist"));
    await processScanJob(job);
    expect(tryClaimScan).toHaveBeenCalled();
    expect(analyzeCode).toHaveBeenCalled();
  });

  it("remembers only the files a completed scan read in full", async () => {
    (findScannedChanges as jest.Mock).mockResolvedValue(null);
    await processScanJob(job);
    expect(recordScannedChanges).toHaveBeenCalledWith("repo-1", "scan-1", [
      expect.objectContaining({path: "src/api.ts"}),
    ]);

    (recordScannedChanges as jest.Mock).mockClear();
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], summary: "", model_name: "m", paths_read: [], paths_unread: ["src/api.ts"],
    });
    await processScanJob(job);
    expect(recordScannedChanges).not.toHaveBeenCalled();
  });

  it("remembers nothing for a scan the reaper closed", async () => {
    (findScannedChanges as jest.Mock).mockResolvedValue(null);
    (updateScanStatus as jest.Mock).mockResolvedValue(false);
    await processScanJob(job);
    expect(recordScannedChanges).not.toHaveBeenCalled();
  });
});

describe("processScanJob — PRs too large to read in full", () => {
  const read = (over: object) =>
    (analyzeCode as jest.Mock).mockResolvedValue({
      issues: [], summary: "", model_name: "m",
      coverage: {filesTotal: 2, filesScanned: 1, truncated: true},
      paths_read: ["src/a.ts"], paths_unread: ["src/big.ts"], ...over,
    });

  beforeEach(() => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(PRO_ORG);
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (getUnreadPaths as jest.Mock).mockResolvedValue([]);
  });

  it("passes the unread files to the check and never counts them as examined", async () => {
    read({});
    await processScanJob(baseJob);

    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toMatchObject({unreadPaths: ["src/big.ts"]});
    expect(saveUnreadPaths).toHaveBeenCalledWith("scan-1", ["src/big.ts"]);
    expect((updateScanStatus as jest.Mock).mock.calls.at(-1)[4].examinedPaths).toEqual(["src/a.ts"]);
  });

  it("keeps files unread by an earlier push on the list after a small push", async () => {
    (getUnreadPaths as jest.Mock).mockResolvedValue(["src/big.ts"]);
    read({coverage: undefined, paths_unread: []});
    await processScanJob({...baseJob, incremental: true} as ScanJobData);
    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toMatchObject({unreadPaths: ["src/big.ts"]});
  });

  it("clears the list once the whole PR is read", async () => {
    (getUnreadPaths as jest.Mock).mockResolvedValue(["src/big.ts"]);
    read({coverage: undefined, paths_read: ["src/a.ts", "src/big.ts"], paths_unread: []});
    await processScanJob(baseJob);
    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toBeUndefined();
  });

  it("carries an open issue in an unread file instead of listing it twice", async () => {
    const known = openIssue({file_path: "src/big.ts", code_snippet: "const key = 'abcdefghijklmnop'"});
    (getOpenPRFindings as jest.Mock).mockResolvedValue([known]);
    read({issues: [{...known, id: undefined}]});
    await processScanJob(baseJob);

    expect(saveFindings).not.toHaveBeenCalled();
    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([known]);
  });
});

describe("processScanJob — ignored paths", () => {
  const SECRET = "AKIA" + "QWERTYUIOPASDFGH";
  const file = (path: string, line: string) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1,2 @@", " a", line, ""].join("\n");
  const CODE = file("src/api.ts", "+const a = 1;");
  const DOCS = file("docs/setup.md", "+Read this first.");
  const LEAK = file("docs/setup.md", `+key = ${SECRET}`);
  const open = (over: object) => ({
    id: "f1", severity: "high", category: "hardcoded_secret", file_path: "docs/setup.md", line_number: 2,
    description: "x", ...over,
  });

  beforeEach(() => {
    (getScanSettings as jest.Mock).mockResolvedValue({...DEFAULT_SCAN_SETTINGS, ignoredPaths: ["docs"]});
    (getOrgByRepoId as jest.Mock).mockResolvedValue({id: "org-1", plan: "pro", subscription_status: "active", scan_month: "2026-07"});
    (tryClaimScan as jest.Mock).mockResolvedValue(true);
    (saveFindings as jest.Mock).mockImplementation(async (_id: string, issues: object[]) => issues);
    (analyzeCode as jest.Mock).mockResolvedValue({issues: [], summary: "clean", paths_read: ["src/api.ts"], paths_unread: []});
  });

  const status = () => (updateScanStatus as jest.Mock).mock.lastCall;

  it("reads only the files that are not ignored", async () => {
    await processScanJob({...baseJob, diff: CODE + DOCS});

    expect((analyzeCode as jest.Mock).mock.calls[0][0]).toBe(CODE);
    expect(status()[3]).toBe("complete");
  });

  it("tells the PR how many files the ignore rules skipped", async () => {
    await processScanJob({...baseJob, diff: CODE + DOCS});
    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toMatchObject({
      unreadPaths: [], ignored: {count: 1, latestPushOnly: false},
    });
  });

  it("stops listing a file as unread once the team ignores it", async () => {
    (getUnreadPaths as jest.Mock).mockResolvedValueOnce(["docs/big.md", "src/big.ts"]);
    await processScanJob({...baseJob, diff: CODE, incremental: true} as ScanJobData);
    expect((postCheckRun as jest.Mock).mock.calls[0][5]).toMatchObject({
      unreadPaths: ["src/big.ts"], ignored: {count: null},
    });
  });

  it("still reports a secret leaked in an ignored file", async () => {
    await processScanJob({...baseJob, diff: CODE + LEAK});

    const findings = (postCheckRun as jest.Mock).mock.calls[0][2];
    expect(findings).toEqual([expect.objectContaining({category: "hardcoded_secret", file_path: "docs/setup.md"})]);
  });

  it("uses no scan when only ignored files changed, and does not call it clean", async () => {
    await processScanJob({...baseJob, diff: DOCS});

    expect(analyzeCode).not.toHaveBeenCalled();
    expect(tryClaimScan).not.toHaveBeenCalled();
    expect(status().slice(3)).toEqual(["skipped", {failureReason: "ignored_paths"}]);
    expect(postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc1234", 42, "ignored_paths", undefined);
  });

  it("fails the check for a secret when only ignored files changed, without using a scan", async () => {
    await processScanJob({...baseJob, diff: LEAK});

    expect(analyzeCode).not.toHaveBeenCalled();
    expect(tryClaimScan).not.toHaveBeenCalled();
    expect((postCheckRun as jest.Mock).mock.calls[0][2]).toHaveLength(1);
    expect(status()[3]).toBe("complete");
  });

  it("keeps a failing check when an ignored-only push leaves issues open elsewhere", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([open({category: "xss", file_path: "src/api.ts"})]);

    await processScanJob({...baseJob, diff: DOCS});

    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toHaveLength(1);
    expect(postSkippedCheckRun).not.toHaveBeenCalled();
  });

  it("clears a secret once the ignored file is read in full without it", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([open({})]);

    await processScanJob({...baseJob, diff: DOCS});

    expect(status()[3]).toBe("complete");
    expect(status()[4].examinedPaths).toEqual(["docs/setup.md"]);
    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([]);
  });

  it("keeps a secret open when a later push only adds lines to the ignored file", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([open({})]);

    await processScanJob({...baseJob, diff: DOCS, incremental: true});

    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toHaveLength(1);
    expect(status()[4].examinedPaths).toEqual([]);
  });

  it("drops earlier non-secret issues in files that are now ignored", async () => {
    (getOpenPRFindings as jest.Mock).mockResolvedValue([open({category: "xss"})]);

    await processScanJob({...baseJob, diff: CODE});

    expect((postCheckRun as jest.Mock).mock.calls[0][3]).toEqual([]);
  });

  it("returns the slot a manual rescan claimed, once", async () => {
    await processScanJob({...baseJob, diff: DOCS, quotaAlreadyClaimed: true});

    expect(markScanCreditRefunded).toHaveBeenCalledWith("scan-1");
    expect(refundScanSlot).toHaveBeenCalledTimes(1);
  });
});
