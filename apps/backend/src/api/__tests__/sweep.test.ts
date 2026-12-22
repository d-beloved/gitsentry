jest.mock("../../lib/ai", () => ({ analyzeSecuritySweep: jest.fn() }));
jest.mock("../../lib/github", () => ({ getSweepDiff: jest.fn().mockRejectedValue(new Error("stop here")) }));
jest.mock("../../lib/securityContext", () => ({ resolveSecurityContext: jest.fn() }));
jest.mock("../../db/queries", () => ({
  saveSweepScan: jest.fn(),
  saveFindings: jest.fn(),
  updateScanStatus: jest.fn(),
  verifyRepoInstallation: jest.fn(),
  getOrgByRepoId: jest.fn(),
  getRepoRow: jest.fn(),
  tryClaimSweepTrial: jest.fn(),
  refundSweepTrial: jest.fn().mockResolvedValue(undefined),
  tryClaimMonthlySweep: jest.fn(),
  refundMonthlySweep: jest.fn().mockResolvedValue(undefined),
  recordFailedAiUsage: jest.fn(),
  recordAiUsage: jest.fn(),
}));

import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";
import sweepRouter from "../sweep";
import {
  getOrgByRepoId,
  verifyRepoInstallation,
  getRepoRow,
  tryClaimSweepTrial,
  tryClaimMonthlySweep,
} from "../../db/queries";

const FREE = {id: "org-1", plan: "free", subscription_status: null, paddle_subscription_id: null};
const LAPSED = {id: "org-1", plan: "free", subscription_status: "past_due", paddle_subscription_id: "sub_1"};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.INTERNAL_API_KEY = "test-internal";
  const app = express();
  app.use(express.json());
  app.use("/api/sweep", sweepRouter);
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
  jest.spyOn(console, "log").mockImplementation(() => {});
  (verifyRepoInstallation as jest.Mock).mockResolvedValue(true);
  (getOrgByRepoId as jest.Mock).mockResolvedValue(FREE);
  (getRepoRow as jest.Mock).mockResolvedValue({github_id: 1, full_name: "acme/app", org_id: "org-1", is_private: false});
  (tryClaimSweepTrial as jest.Mock).mockResolvedValue(true);
});

function sweep() {
  return fetch(`${baseUrl}/api/sweep`, {
    method: "POST",
    headers: {"Content-Type": "application/json", Authorization: "Bearer test-internal"},
    body: JSON.stringify({repoId: "repo-1", installationId: 42}),
  });
}

describe("POST /api/sweep — plan gates", () => {
  it("refuses a private repo on the free plan without spending the trial", async () => {
    (getRepoRow as jest.Mock).mockResolvedValue({github_id: 1, full_name: "acme/app", org_id: "org-1", is_private: true});

    const res = await sweep();

    expect(res.status).toBe(402);
    expect((await res.json()).error).toMatch(/Private repositories need a paid plan/);
    expect(tryClaimSweepTrial).not.toHaveBeenCalled();
  });

  it("refuses a lapsed subscription without claiming a sweep", async () => {
    (getOrgByRepoId as jest.Mock).mockResolvedValue(LAPSED);

    const res = await sweep();

    expect(res.status).toBe(402);
    expect((await res.json()).error).toMatch(/subscription is inactive/);
    expect(tryClaimSweepTrial).not.toHaveBeenCalled();
    expect(tryClaimMonthlySweep).not.toHaveBeenCalled();
  });

  it("still lets a free org spend its trial on a public repo", async () => {
    await sweep();

    expect(tryClaimSweepTrial).toHaveBeenCalledWith("org-1");
  });
});
