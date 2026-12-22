// A check left waiting blocks the PR for good, so every ending must close it.
const request = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request})})),
}));

import {cancelWaitingCheck, postCheckProgress, postIncompleteCheckRun, postSkippedCheckRun} from "../github";

type Run = {id: number; status: string; conclusion?: string};
function runs(list: Run[] | Error): void {
  request.mockImplementation(async (route: string) => {
    if (!route.startsWith("GET ")) return {data: {}};
    if (list instanceof Error) throw list;
    return {data: {check_runs: list}};
  });
}
const writes = () => request.mock.calls.filter(([r]) => !r.startsWith("GET ")).map(([r, p]) => [r.split(" ")[0], p]);

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "test";
  request.mockReset();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

it("shows a push as waiting, then updates that same check when scanning starts", async () => {
  runs([]);
  await postCheckProgress("acme/app", "sha", 42, "settling");
  expect(writes()).toEqual([["POST", expect.objectContaining({head_sha: "sha", status: "queued"})]]);

  request.mockReset();
  runs([{id: 9, status: "queued"}]);
  await postCheckProgress("acme/app", "sha", 42, "scanning");
  expect(writes()).toEqual([["PATCH", expect.objectContaining({check_run_id: 9, status: "in_progress"})]]);
});

it("closes the waiting check with the result", async () => {
  runs([{id: 8, status: "completed", conclusion: "failure"}, {id: 9, status: "in_progress"}]);
  await postIncompleteCheckRun("acme/app", "sha", 42, true);
  expect(writes()).toEqual([
    ["PATCH", expect.objectContaining({check_run_id: 9, status: "completed", conclusion: "timed_out"})],
  ]);
});

it("still posts the result when the waiting check can't be read", async () => {
  runs(new Error("down"));
  await postIncompleteCheckRun("acme/app", "sha", 42, true);
  expect(writes()).toEqual([["POST", expect.objectContaining({status: "completed", conclusion: "timed_out"})]]);
});

it("a skipped scan closes a waiting check, but never replaces a real result", async () => {
  runs([{id: 9, status: "queued"}]);
  await postSkippedCheckRun("acme/app", "sha", 42, "quota_exceeded");
  expect(writes()).toEqual([["PATCH", expect.objectContaining({check_run_id: 9, conclusion: "neutral"})]]);

  request.mockReset();
  runs([{id: 9, status: "completed", conclusion: "failure"}]);
  await postSkippedCheckRun("acme/app", "sha", 42, "quota_exceeded");
  expect(writes()).toEqual([]);
});

it("an unscanned commit is cancelled, which keeps merging blocked", async () => {
  runs([{id: 8, status: "completed", conclusion: "success"}, {id: 9, status: "queued"}]);
  await cancelWaitingCheck("acme/app", "sha", 42, "superseded");
  expect(writes()).toEqual([["PATCH", expect.objectContaining({check_run_id: 9, conclusion: "cancelled"})]]);
});
