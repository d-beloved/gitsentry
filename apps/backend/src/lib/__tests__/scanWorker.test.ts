// A bug in the terminal-error branch replaces the real failure cause with its own.
jest.mock("../../db/queries", () => ({
  markScanStarted: jest.fn().mockResolvedValue(true),
  getOrgByRepoId: jest.fn(),
  getScanRefundState: jest.fn().mockResolvedValue({quotaClaimed: false, creditRefunded: true}),
  updateScanStatus: jest.fn().mockResolvedValue(false),
  refundScanSlot: jest.fn().mockResolvedValue(undefined),
  saveFindings: jest.fn(),
  tryClaimScan: jest.fn(),
  getPreviousPRCommentId: jest.fn(),
  getOpenPRFindings: jest.fn(),
  updateScanCommentId: jest.fn(),
  recordFailedAiUsage: jest.fn(),
  recordAiUsage: jest.fn(),
  scanQuotaAlreadyClaimed: jest.fn(),
  getUnreadPaths: jest.fn().mockResolvedValue([]),
  saveUnreadPaths: jest.fn().mockResolvedValue(undefined),
  recordScannedChanges: jest.fn().mockResolvedValue(undefined),
  markScanQuotaClaimed: jest.fn(),
  markScanCreditRefunded: jest.fn(),
  getScanSettings: jest.fn().mockResolvedValue({blockOn: "any", ignoredPaths: [], skipTargetBranches: [], skipLabels: []}),
}));
jest.mock("../github", () => ({
  postPRReview: jest.fn(),
  postCommitComment: jest.fn(),
  postCheckRun: jest.fn(),
  postUpgradeComment: jest.fn(),
  postSkippedCheckRun: jest.fn(),
  postIncompleteCheckRun: jest.fn().mockResolvedValue(undefined),
  postSubscriptionPausedComment: jest.fn(),
  hasRequiredCheck: jest.fn().mockReturnValue(false),
  setupBranchProtection: jest.fn(),
}));
jest.mock("../notifier", () => ({
  notifyIfNeeded: jest.fn(),
  notifyScanFailure: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../securityContext", () => ({resolveSecurityContext: jest.fn()}));
jest.mock("../differ", () => ({
  extractScannablePaths: jest.fn().mockReturnValue([]),
  fingerprintChanges: jest.fn().mockReturnValue([]),
  hasScannableContent: jest.fn().mockReturnValue(true),
  splitIgnored: jest.fn(),
}));

import type Bull from "bull";
import processor from "../workers/scanWorker";
import { AITimeoutError } from "../aiDeadline";
import { getOrgByRepoId } from "../../db/queries";
import type { ScanJobData } from "../../../../../packages/scanner-contract/types";

const mockGetOrg = getOrgByRepoId as jest.MockedFunction<typeof getOrgByRepoId>;

function fakeJob(): Bull.Job<ScanJobData> & {discard: jest.Mock} {
  return {
    id: 45,
    attemptsMade: 0,
    opts: {attempts: 3},
    discard: jest.fn(),
    data: {
      scanId: "scan-1",
      repoId: "repo-1",
      repoFullName: "acme/api",
      diff: "diff --git a/a.ts b/a.ts",
      context: {repo: "acme/api", branch: "main", triggerType: "push", author: null},
      installationId: 1,
      prNumber: null,
      commitSha: null,
      branch: "main",
      triggerType: "push",
    },
  } as unknown as Bull.Job<ScanJobData> & {discard: jest.Mock};
}

beforeEach(() => {
  jest.clearAllMocks();
  // The failure path calls this again for the refund; only the first call is under test.
  mockGetOrg.mockResolvedValue(null);
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("scanWorkerProcessor terminal errors", () => {
  it("discards the job and rethrows the original AI timeout", async () => {
    const job = fakeJob();
    const timeout = new AITimeoutError("[ai] AI call timed out after 120s");
    mockGetOrg.mockRejectedValueOnce(timeout);

    // discard() is synchronous; awaiting it as a promise would replace the timeout
    // with a TypeError.
    await expect(processor(job)).rejects.toBe(timeout);
    expect(job.discard).toHaveBeenCalledTimes(1);
  });

  it("leaves a retryable error alone", async () => {
    const job = fakeJob();
    const transient = new Error("supabase unreachable");
    mockGetOrg.mockRejectedValueOnce(transient);

    await expect(processor(job)).rejects.toBe(transient);
    expect(job.discard).not.toHaveBeenCalled();
  });
});
