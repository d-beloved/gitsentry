const add = jest.fn();
const startPRScan = jest.fn();
jest.mock("../queue", () => ({
  createQueue: jest.fn(() => ({add, on: jest.fn(), process: jest.fn()})),
}));
jest.mock("../github", () => ({
  getPullRequest: jest.fn(),
  cancelWaitingCheck: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../db/queries", () => ({
  scanExistsForCommit: jest.fn().mockResolvedValue(false),
  releaseWebhookKey: jest.fn(),
}));
jest.mock("../../webhooks/pullRequest", () => ({
  startPRScan,
  abandonPRScan: jest.fn(),
  commitKeyFor: (id: number, sha: string) => `pr-commit:${id}:${sha}`,
}));

import {releaseWebhookKey, scanExistsForCommit} from "../../db/queries";
import {cancelWaitingCheck, getPullRequest} from "../github";
import {deferScan, settlePush, settleSeconds, startSettleQueue} from "../settle";

const input = {
  installationId: 42,
  repo: {githubId: 5, fullName: "acme/app", isPrivate: false, owner: {githubId: 1, login: "acme", avatarUrl: null}},
  prNumber: 7, headSha: "new", headRef: "feat", author: "dev", isUpdate: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

it("scans at once without Redis, and holds pushes with it", async () => {
  await expect(deferScan(input)).resolves.toBe(false);

  process.env.REDIS_URL = "redis://localhost:6379";
  startSettleQueue();
  delete process.env.REDIS_URL;
  add.mockResolvedValue({});
  await expect(deferScan(input)).resolves.toBe(true);
  expect(add).toHaveBeenCalledWith(input, {delay: 120_000});

  add.mockRejectedValue(new Error("down"));
  await expect(deferScan(input)).resolves.toBe(false);
});

it("scans only the PR's latest commit, once", async () => {
  (getPullRequest as jest.Mock).mockResolvedValue({headSha: "newer", baseSha: "b"});
  await settlePush(input);
  expect(startPRScan).not.toHaveBeenCalled();
  expect(releaseWebhookKey).toHaveBeenCalledWith("pr-commit:5:new");
  expect(cancelWaitingCheck).toHaveBeenCalledWith("acme/app", "new", 42, "superseded");

  (getPullRequest as jest.Mock).mockResolvedValue({headSha: "new", baseSha: "b"});
  (scanExistsForCommit as jest.Mock).mockResolvedValueOnce(true);
  await settlePush(input);
  expect(startPRScan).not.toHaveBeenCalled();

  await settlePush(input);
  expect(startPRScan).toHaveBeenCalledWith(input);
  expect(releaseWebhookKey).toHaveBeenCalledTimes(1);
  expect(cancelWaitingCheck).toHaveBeenCalledTimes(1);
});

it("frees the commit when the PR went back to draft, so marking it ready scans it", async () => {
  (getPullRequest as jest.Mock).mockResolvedValue({headSha: "new", baseSha: "b", draft: true});
  await settlePush(input);
  expect(startPRScan).not.toHaveBeenCalled();
  expect(releaseWebhookKey).toHaveBeenCalledWith("pr-commit:5:new");
  expect(cancelWaitingCheck).toHaveBeenCalledWith("acme/app", "new", 42, "draft");
});

it("reads the window from the environment", () => {
  expect([undefined, "", "abc", "-5", "0", "30"].map((v) => settleSeconds(v ?? ""))).toEqual([120, 120, 120, 120, 0, 30]);
});
