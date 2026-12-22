const mockRequest = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request: mockRequest})})),
}));

import {formatReviewBody, getDiff, postCheckRun} from "../github";
import type {Finding} from "../../../../../packages/scanner-contract/types";

const partial = {filesTotal: 3, filesScanned: 2, truncated: true, unreadPaths: ["src/big.ts"]};
const finding = {
  severity: "high", category: "xss", file_path: "a.ts", line_number: 1,
  code_snippet: null, description: "d", fix_suggestion: "f",
} as unknown as Finding;

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "a2V5";
  mockRequest.mockReset().mockResolvedValue({data: {check_runs: []}});
});

const posted = () => mockRequest.mock.calls.find(([route]) => route.startsWith("POST "))![1];

describe("postCheckRun on a partly read PR", () => {
  it("is neutral, not green, when the files read were clean", async () => {
    await postCheckRun("acme/app", "sha", [], [], 1, partial);
    expect(posted().conclusion).toBe("neutral");
    expect(posted().output.title).toContain("Partial scan");
  });

  it("stays red with issues, and says the scan was partial", async () => {
    await postCheckRun("acme/app", "sha", [finding], [], 1, partial);
    expect(posted().conclusion).toBe("failure");
    expect(posted().output.summary).toContain("Partial scan");
  });

  it("is green when everything was read", async () => {
    await postCheckRun("acme/app", "sha", [], [], 1, {filesTotal: 3, filesScanned: 3, truncated: true, unreadPaths: []});
    expect(posted().conclusion).toBe("success");
  });
});

describe("postCheckRun when only critical and high block", () => {
  const low = {...finding, severity: "low", file_path: "b.ts"} as Finding;

  it("is neutral with the issues listed as warnings when none of them block", async () => {
    await postCheckRun("acme/app", "sha", [low], [], 1, undefined, "high");
    expect(posted().conclusion).toBe("neutral");
    expect(posted().output.title).toMatch(/^1 warning: /);
    expect(posted().output.summary).toContain("b.ts:1");
    expect(posted().output.summary).not.toContain("before merging:");
  });

  it("fails on a high issue and lists the rest separately", async () => {
    await postCheckRun("acme/app", "sha", [low], [finding], 1, undefined, "high");
    expect(posted().conclusion).toBe("failure");
    expect(posted().output.title).toMatch(/^1 security issue found: .*, plus 1 warning$/);
    expect(posted().output.summary).toMatch(/before merging:[^]*a\.ts:1[^]*Warnings[^]*b\.ts:1/);
  });

  it("fails on any issue by default", async () => {
    await postCheckRun("acme/app", "sha", [low], [], 1);
    expect(posted().conclusion).toBe("failure");
  });
});

it("never calls a partly read PR clean in the comment", () => {
  const body = formatReviewBody([], [], "", "scan-abc12345", false, partial);
  expect(body).toContain("Partial scan");
  expect(body).not.toContain("✅");
});

it("compares branches when GitHub refuses the PR diff as too large", async () => {
  mockRequest
    .mockRejectedValueOnce(Object.assign(new Error("too large"), {status: 406}))
    .mockResolvedValueOnce({data: {head: {sha: "h"}, base: {sha: "b"}}})
    .mockResolvedValueOnce({data: "diff --git"});
  await expect(getDiff("acme/app", 7, 1)).resolves.toBe("diff --git");
  expect(mockRequest.mock.calls[2][1].basehead).toBe("b...h");
});

describe("postCheckRun with issues", () => {
  it("names each issue's severity, file and line, worst first", async () => {
    const low = {...finding, severity: "low", file_path: "b.ts", line_number: null, description: "one\ntwo <img>"} as Finding;
    await postCheckRun("acme/app", "sha", [low], [{...finding, line_number: 42}], 1);
    const {title, summary} = posted().output;
    expect(title).toBe("2 security issues found: 1 high, 1 low");
    expect(summary).toContain("**HIGH** `a.ts:42`");
    expect(summary).toContain("**LOW** `b.ts` ");
    expect(summary).toContain("one two img");
    expect(summary.indexOf("HIGH")).toBeLessThan(summary.indexOf("LOW"));
  });

  it("caps a long list so GitHub accepts the check", async () => {
    const many = Array.from({length: 400}, () => ({...finding, description: "x".repeat(5000)}));
    await postCheckRun("acme/app", "sha", many, [], 1);
    expect(posted().output.summary).toContain("350 more in the PR comment");
    expect(posted().output.summary.length).toBeLessThan(65_535);
  });
});
