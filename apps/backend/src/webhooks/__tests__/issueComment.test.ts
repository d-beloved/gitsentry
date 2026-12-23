const request = jest.fn();
jest.mock("../../lib/github", () => ({
  getDiff: jest.fn(),
  getInstallationOctokit: jest.fn(async () => ({request})),
}));
jest.mock("../../lib/quotaAlert", () => ({
  warnIfQuotaLow: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../db/queries", () => ({
  saveScan: jest.fn(),
  getOrgByInstallationId: jest.fn(),
  tryClaimScan: jest.fn(),
  packScansLeft: jest.fn(),
  markScanQuotaClaimed: jest.fn().mockResolvedValue(undefined),
  refundScanSlot: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/queue", () => ({
  dispatchScan: jest.fn(),
}));

import { handleIssueComment } from "../issueComment";
import { warnIfQuotaLow } from "../../lib/quotaAlert";
import { getDiff } from "../../lib/github";
import {
  saveScan,
  getOrgByInstallationId,
  tryClaimScan,
  packScansLeft,
  markScanQuotaClaimed,
  refundScanSlot,
} from "../../db/queries";
import { dispatchScan } from "../../lib/queue";

const STARTER = {id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-12", paddle_subscription_id: "sub_1"};
const FREE = {id: "org-1", plan: "free", subscription_status: null, scan_month: "2026-12", paddle_subscription_id: null};
const LAPSED = {id: "org-1", plan: "free", subscription_status: "past_due", scan_month: "2026-12", paddle_subscription_id: "sub_1"};

const CODE_DIFF = "diff --git a/src/a.ts b/src/a.ts\n+const token = req.query.token;";

function payload(over: {private?: boolean} = {}): Record<string, unknown> {
  return {
    action: "created",
    comment: {body: "/gitsentry scan", author_association: "OWNER"},
    issue: {number: 7, pull_request: {}},
    repository: {
      id: 555,
      full_name: "acme/app",
      private: over.private ?? false,
      owner: {id: 1, login: "acme", avatar_url: null},
    },
    installation: {id: 42},
    sender: {login: "dev"},
  };
}

function postedComments(): string[] {
  return request.mock.calls
    .filter(([route]) => (route as string).startsWith("POST"))
    .map(([, params]) => (params as {body: string}).body);
}

beforeEach(() => {
  jest.clearAllMocks();
  request.mockImplementation(async (route: string) =>
    route.startsWith("GET") ? {data: {head: {sha: "abc1234", ref: "feat"}, user: {login: "dev"}}} : {data: {}},
  );
  (getOrgByInstallationId as jest.Mock).mockResolvedValue(STARTER);
  (tryClaimScan as jest.Mock).mockResolvedValue(true);
  (packScansLeft as jest.Mock).mockResolvedValue(0);
  (getDiff as jest.Mock).mockResolvedValue(CODE_DIFF);
  (saveScan as jest.Mock).mockResolvedValue({id: "scan-1", repo_id: "repo-1"});
});

describe("handleIssueComment — eligibility", () => {
  it("refuses a private repo on the free plan without claiming quota", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue(FREE);

    await handleIssueComment(payload({private: true}));

    expect(tryClaimScan).not.toHaveBeenCalled();
    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postedComments()[0]).toContain("Private repositories need a paid plan");
  });

  it("refuses a lapsed subscription even on a public repo", async () => {
    (getOrgByInstallationId as jest.Mock).mockResolvedValue(LAPSED);

    await handleIssueComment(payload());

    expect(tryClaimScan).not.toHaveBeenCalled();
    expect(dispatchScan).not.toHaveBeenCalled();
    expect(postedComments()[0]).toContain("subscription is inactive");
  });

  it("scans a private repo on a paid plan and marks the row as owning the slot", async () => {
    await handleIssueComment(payload({private: true}));

    expect(tryClaimScan).toHaveBeenCalled();
    expect(warnIfQuotaLow).toHaveBeenCalledTimes(1);
    expect(markScanQuotaClaimed).toHaveBeenCalledWith("scan-1");
    expect(dispatchScan).toHaveBeenCalledWith(
      expect.objectContaining({scanId: "scan-1", quotaAlreadyClaimed: true}),
      expect.any(String),
    );
    expect(refundScanSlot).not.toHaveBeenCalled();
  });
});

describe("handleIssueComment — refunding a claimed slot no scan row owns", () => {
  it("refunds when the diff is empty", async () => {
    (getDiff as jest.Mock).mockResolvedValue("");

    await handleIssueComment(payload());

    expect(refundScanSlot).toHaveBeenCalledWith("org-1", "starter", "2026-12", true);
    expect(dispatchScan).not.toHaveBeenCalled();
  });

  it("refunds when the diff fetch throws", async () => {
    (getDiff as jest.Mock).mockRejectedValue(new Error("502"));

    await expect(handleIssueComment(payload())).rejects.toThrow("502");
    expect(refundScanSlot).toHaveBeenCalledTimes(1);
  });

  it("refunds when the acknowledgement comment fails to post", async () => {
    request.mockImplementation(async (route: string) => {
      if (route.startsWith("GET")) return {data: {head: {sha: "abc1234", ref: "feat"}, user: {login: "dev"}}};
      throw new Error("403");
    });

    await expect(handleIssueComment(payload())).rejects.toThrow("403");
    expect(refundScanSlot).toHaveBeenCalledTimes(1);
    expect(getDiff).not.toHaveBeenCalled();
  });

  it("refunds when saving the scan row throws", async () => {
    (saveScan as jest.Mock).mockRejectedValue(new Error("db down"));

    await expect(handleIssueComment(payload())).rejects.toThrow("db down");
    expect(refundScanSlot).toHaveBeenCalledTimes(1);
  });
  it("follows up the Scanning… comment when the scan can't start", async () => {
    (saveScan as jest.Mock).mockRejectedValue(new Error("db down"));

    await expect(handleIssueComment(payload())).rejects.toThrow("db down");
    const comments = postedComments();
    expect(comments).toHaveLength(2);
    expect(comments[1]).toMatch(/couldn't be started.*did not use a scan/);
  });

  it("tells the user there was nothing to scan when the diff is empty", async () => {
    (getDiff as jest.Mock).mockResolvedValue("");

    await handleIssueComment(payload());
    expect(postedComments()[1]).toMatch(/no changes to scan/);
  });

  it("posts no follow-up when the acknowledgement itself failed", async () => {
    request.mockImplementation(async (route: string) => {
      if (route.startsWith("GET")) return {data: {head: {sha: "abc1234", ref: "feat"}, user: {login: "dev"}}};
      throw new Error("403");
    });

    await expect(handleIssueComment(payload())).rejects.toThrow("403");
    expect(request.mock.calls.filter(([r]) => (r as string).startsWith("POST"))).toHaveLength(1);
  });
});
