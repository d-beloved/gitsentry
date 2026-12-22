// Our check can be required by branch protection or by a ruleset. Missing either leaves a PR stuck.
const request = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request})})),
}));

import {hasCheckRun, listOpenPRs, requiresOurCheck} from "../github";

const OURS = "Gitsentry Security Scan";
const answers = (branch: unknown, rules: unknown) =>
  request.mockImplementation(async (route: string) => {
    const data = route.includes("/rules/") ? rules : branch;
    if (data instanceof Error) throw data;
    return {data};
  });
const status = (code: number) => Object.assign(new Error("no"), {status: code});
const rule = (context: string) => ({type: "required_status_checks", parameters: {required_status_checks: [{context}]}});
const classic = (context: string) => ({protection: {required_status_checks: {contexts: [context]}}});

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "test";
  request.mockReset();
});

it.each([
  ["branch protection", classic(OURS), [], true],
  ["a ruleset", {}, [{type: "deletion"}, rule(OURS)], true],
  ["only other checks", classic("build"), [rule("build")], false],
  ["no protection", {}, [], false],
  ["a plan without rulesets", {}, status(403), false],
])("reads whether our check is required: %s", async (_name, branch, rules, expected) => {
  answers(branch, rules);
  await expect(requiresOurCheck("acme/app", "main", 42)).resolves.toBe(expected);
});

it("doesn't guess when GitHub is down", async () => {
  answers({}, status(500));
  await expect(requiresOurCheck("acme/app", "main", 42)).rejects.toThrow();
});

it.each([
  [[], false],
  [[{status: "completed", conclusion: "cancelled"}], false],
  [[{status: "queued", conclusion: null}], true],
  [[{status: "completed", conclusion: "cancelled"}, {status: "completed", conclusion: "failure"}], true],
])("counts only checks that answer the PR: %j", async (check_runs, expected) => {
  request.mockResolvedValue({data: {check_runs}});
  await expect(hasCheckRun("acme/app", "sha", 42)).resolves.toBe(expected);
});

it("reads every page of open PRs", async () => {
  request.mockImplementation(async (_route: string, {page}: {page: number}) => ({data: Array(page === 1 ? 100 : 3).fill({number: page})}));
  await expect(listOpenPRs("acme/app", 42)).resolves.toHaveLength(103);
});
