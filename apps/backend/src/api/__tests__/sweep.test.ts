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
  recordAiUsage: jest.fn().mockResolvedValue(undefined),
  getScanSettings: jest.fn(),
  saveUnreadPaths: jest.fn().mockResolvedValue(undefined),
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
  refundSweepTrial,
  getScanSettings,
  saveSweepScan,
  saveFindings,
  saveUnreadPaths,
  updateScanStatus,
} from "../../db/queries";
import { analyzeSecuritySweep } from "../../lib/ai";
import { getSweepDiff } from "../../lib/github";
import { resolveSecurityContext } from "../../lib/securityContext";
import { DEFAULT_SCAN_SETTINGS } from "../../lib/repoSettings";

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
  (getScanSettings as jest.Mock).mockResolvedValue(DEFAULT_SCAN_SETTINGS);
  (saveSweepScan as jest.Mock).mockResolvedValue({id: "scan-1"});
  (saveFindings as jest.Mock).mockImplementation(async (_id, issues) => issues);
  (resolveSecurityContext as jest.Mock).mockResolvedValue({repoSecurityContext: "", classification: undefined});
  (updateScanStatus as jest.Mock).mockResolvedValue(true);
});

function sweep(extra: object = {}) {
  return fetch(`${baseUrl}/api/sweep`, {
    method: "POST",
    headers: {"Content-Type": "application/json", Authorization: "Bearer test-internal"},
    body: JSON.stringify({repoId: "repo-1", installationId: 42, ...extra}),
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

const change = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n const a = 1;\n+${line}\n`;

describe("POST /api/sweep — what it reads", () => {
  it("sweeps the chosen branch and only closes findings in files it read", async () => {
    (getSweepDiff as jest.Mock).mockResolvedValue(change("src/a.ts", "run();"));
    (analyzeSecuritySweep as jest.Mock).mockResolvedValue({
      issues: [], summary: "ok", paths_read: ["src/a.ts"], paths_unread: ["src/big.ts"],
    });

    const res = await sweep({branch: "dev"});

    expect(res.status).toBe(200);
    expect(getSweepDiff).toHaveBeenCalledWith("acme/app", "dev", 42);
    expect(saveUnreadPaths).toHaveBeenCalledWith("scan-1", ["src/big.ts"]);
    expect((updateScanStatus as jest.Mock).mock.calls[0][4].examinedPaths).toEqual(["src/a.ts"]);
  });

  it("closes nothing when it can't tell which files were read", async () => {
    (getSweepDiff as jest.Mock).mockResolvedValue(change("src/a.ts", "run();"));
    (analyzeSecuritySweep as jest.Mock).mockResolvedValue({issues: [], summary: "ok"});

    await sweep();

    expect((updateScanStatus as jest.Mock).mock.calls[0][4].examinedPaths).toEqual([]);
  });

  it("refunds the sweep and names the branch when it doesn't exist", async () => {
    (getSweepDiff as jest.Mock).mockRejectedValue(Object.assign(new Error("Not Found"), {status: 404}));

    const res = await sweep({branch: "gone"});

    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain("gone");
    expect(refundSweepTrial).toHaveBeenCalledWith("org-1");
    expect(saveSweepScan).not.toHaveBeenCalled();
  });

  it("rejects a branch that isn't a name before spending the trial", async () => {
    const res = await sweep({branch: {ref: "main"}});

    expect(res.status).toBe(400);
    expect(tryClaimSweepTrial).not.toHaveBeenCalled();
  });

  it("keeps ignored files away from the review", async () => {
    (getScanSettings as jest.Mock).mockResolvedValue({...DEFAULT_SCAN_SETTINGS, ignoredPaths: ["docs"]});
    (getSweepDiff as jest.Mock).mockResolvedValue(change("docs/a.md", "hello") + change("src/a.ts", "run();"));
    (analyzeSecuritySweep as jest.Mock).mockResolvedValue({issues: [], summary: "ok", paths_read: ["src/a.ts"]});

    const res = await sweep();

    const diff = (analyzeSecuritySweep as jest.Mock).mock.calls[0][0];
    expect(diff).toContain("src/a.ts");
    expect(diff).not.toContain("docs/a.md");
    expect(await res.json()).toMatchObject({ignoredFiles: 1});
  });

  it("refunds the sweep when only ignored files changed", async () => {
    (getScanSettings as jest.Mock).mockResolvedValue({...DEFAULT_SCAN_SETTINGS, ignoredPaths: ["docs"]});
    (getSweepDiff as jest.Mock).mockResolvedValue(change("docs/a.md", "hello"));

    const res = await sweep();

    expect(res.status).toBe(422);
    expect(refundSweepTrial).toHaveBeenCalled();
    expect(analyzeSecuritySweep).not.toHaveBeenCalled();
  });
});
