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
  getOrgByRepoId: jest.fn(),
  verifyRepoInstallation: jest.fn(),
  getRepoRow: jest.fn(),
  tryClaimScan: jest.fn(),
  packScansLeft: jest.fn(),
  markScanQuotaClaimed: jest.fn().mockResolvedValue(undefined),
  refundScanSlot: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/queue", () => ({
  dispatchScan: jest.fn(),
}));

import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";
import rescanRouter from "../rescan";
import { warnIfQuotaLow } from "../../lib/quotaAlert";
import { getDiff } from "../../lib/github";
import {
  saveScan,
  getOrgByRepoId,
  verifyRepoInstallation,
  getRepoRow,
  tryClaimScan,
  packScansLeft,
  refundScanSlot,
} from "../../db/queries";
import { dispatchScan } from "../../lib/queue";

const STARTER = {id: "org-1", plan: "starter", subscription_status: "active", scan_month: "2026-12", scan_count_month: 3, paddle_subscription_id: "sub_1"};
const FREE = {id: "org-1", plan: "free", subscription_status: null, scan_month: "2026-12", scan_count_month: 0, paddle_subscription_id: null};
const CODE_DIFF = "diff --git a/src/a.ts b/src/a.ts\n+const token = req.query.token;";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.INTERNAL_API_KEY = "test-internal";
  const app = express();
  app.use(express.json());
  app.use("/api/rescan", rescanRouter);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  request.mockResolvedValue({data: {head: {sha: "abc1234", ref: "feat"}, user: {login: "dev"}}});
  (verifyRepoInstallation as jest.Mock).mockResolvedValue(true);
  (getOrgByRepoId as jest.Mock).mockResolvedValue(STARTER);
  (getRepoRow as jest.Mock).mockResolvedValue({github_id: 555, full_name: "acme/app", org_id: "org-1", is_private: false});
  (tryClaimScan as jest.Mock).mockResolvedValue(true);
  (packScansLeft as jest.Mock).mockResolvedValue(0);
  (getDiff as jest.Mock).mockResolvedValue(CODE_DIFF);
  (saveScan as jest.Mock).mockResolvedValue({id: "scan-1", repo_id: "repo-1"});
});

afterEach(() => {
  jest.restoreAllMocks();
});

function rescan(): Promise<Response> {
  return fetch(`${baseUrl}/api/rescan`, {
    method: "POST",
    headers: {"Content-Type": "application/json", Authorization: "Bearer test-internal"},
    body: JSON.stringify({repoId: "repo-1", prNumber: 7, installationId: 42}),
  });
}

describe("POST /api/rescan", () => {
  it("dispatches a scan without refunding the slot", async () => {
    const res = await rescan();

    expect(warnIfQuotaLow).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(dispatchScan).toHaveBeenCalled();
    expect(refundScanSlot).not.toHaveBeenCalled();
  });

  it("claims against the plan limit plus given scans", async () => {
    const month = new Date().toISOString().slice(0, 7);
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      ...STARTER, paddle_subscription_id: null, scan_month: month, scan_count_month: 52, bonus_scans: 20, bonus_scans_month: month,
    });

    const res = await rescan();

    expect(tryClaimScan).toHaveBeenCalledWith("org-1", 70, "starter", month, false);
    expect(await res.json()).toMatchObject({remaining: 17});
  });

  it("adds bought scans to what's left", async () => {
    const month = new Date().toISOString().slice(0, 7);
    (getOrgByRepoId as jest.Mock).mockResolvedValue({
      ...STARTER, paddle_subscription_id: null, scan_month: month, scan_count_month: 50,
    });
    (packScansLeft as jest.Mock).mockResolvedValue(49);

    expect(await (await rescan()).json()).toMatchObject({remaining: 49});
  });

  it("refuses a private repo on the free plan before claiming quota", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(FREE);
    (getRepoRow as jest.Mock).mockResolvedValue({github_id: 555, full_name: "acme/app", org_id: "org-1", is_private: true});

    const res = await rescan();

    expect(res.status).toBe(402);
    expect(tryClaimScan).not.toHaveBeenCalled();
  });

  it("refunds the slot when the PR has no diff", async () => {
    (getDiff as jest.Mock).mockResolvedValue("");

    const res = await rescan();

    expect(res.status).toBe(422);
    expect(refundScanSlot).toHaveBeenCalledWith("org-1", "starter", "2026-12", true);
  });

  it("returns a 500 and refunds the slot when GitHub throws", async () => {
    (getDiff as jest.Mock).mockRejectedValue(new Error("502"));

    const res = await rescan();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({error: "Internal error"});
    expect(refundScanSlot).toHaveBeenCalledTimes(1);
    expect(dispatchScan).not.toHaveBeenCalled();
  });

  it("returns a 500 instead of crashing when a lookup before the claim throws", async () => {
    (verifyRepoInstallation as jest.Mock).mockRejectedValue(new Error("db down"));

    const res = await rescan();

    expect(res.status).toBe(500);
    expect(refundScanSlot).not.toHaveBeenCalled();
  });
});
