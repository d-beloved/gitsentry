// PRs open before our check was required get no webhook, so they'd wait for it forever.

const github = {
  hasCheckRun: jest.fn(), listOpenPRs: jest.fn(), requiresOurCheck: jest.fn(),
  postIncompleteCheckRun: jest.fn(), postSkippedCheckRun: jest.fn(),
  hasRequiredCheck: jest.fn((org: {plan: string}) => org.plan === "pro"),
};
const pullRequest = {
  commitKeyFor: (id: number, sha: string) => `pr-commit:${id}:${sha}`,
  handlePR: jest.fn(), postStoredResult: jest.fn(),
};
const db = {getInstalledRepos: jest.fn(), getScansForCommit: jest.fn(), releaseWebhookKey: jest.fn(), refundScanSlot: jest.fn()};
jest.mock("../../lib/github", () => github);
jest.mock("../pullRequest", () => pullRequest);
jest.mock("../../db/queries", () => db);

const NOW = Date.parse("2030-01-20T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const DAY = 24 * 60;

const repo = (over: Record<string, unknown> = {}) => ({
  id: "r1", full_name: "acme/app", installation_id: 42, org: {plan: "pro", subscription_status: "active"}, ...over,
});
const pr = (over: Record<string, unknown> = {}) => ({
  number: 7, draft: false, updated_at: ago(DAY), user: {login: "dev", type: "User"},
  head: {sha: "abc", ref: "feature"}, base: {ref: "main", repo: {id: 99, full_name: "acme/app"}}, ...over,
});

let run: (now?: number) => Promise<number>;

beforeEach(async () => {
  jest.resetModules();
  jest.resetAllMocks();
  for (const level of ["log", "warn", "error"] as const) jest.spyOn(console, level).mockImplementation(() => {});
  github.hasRequiredCheck.mockImplementation((org) => org.plan === "pro");
  github.requiresOurCheck.mockResolvedValue(true);
  github.hasCheckRun.mockResolvedValue(false);
  github.listOpenPRs.mockResolvedValue([pr()]);
  db.getInstalledRepos.mockResolvedValue([repo()]);
  db.getScansForCommit.mockResolvedValue([]);
  ({answerOpenPRs: run} = await import("../openPRs"));
});

const nothingPosted = () => {
  expect(pullRequest.handlePR).not.toHaveBeenCalled();
  expect(pullRequest.postStoredResult).not.toHaveBeenCalled();
  expect(github.postSkippedCheckRun).not.toHaveBeenCalled();
  expect(github.postIncompleteCheckRun).not.toHaveBeenCalled();
};

it("handles a PR with no check as if it had just been opened", async () => {
  await expect(run(NOW)).resolves.toBe(1);
  expect(pullRequest.handlePR).toHaveBeenCalledWith({
    action: "opened", pull_request: pr(), repository: pr().base.repo, installation: {id: 42},
  });
  // An earlier plan may have claimed the commit without posting a check.
  expect(db.releaseWebhookKey).toHaveBeenCalledWith("pr-commit:99:abc");
  expect(db.releaseWebhookKey.mock.invocationCallOrder[0]).toBeLessThan(pullRequest.handlePR.mock.invocationCallOrder[0]);
});

it.each([
  ["it is a draft", () => github.listOpenPRs.mockResolvedValue([pr({draft: true})])],
  ["it was active minutes ago", () => github.listOpenPRs.mockResolvedValue([pr({updated_at: ago(9)})])],
  ["its branch doesn't require our check", () => github.requiresOurCheck.mockResolvedValue(false)],
  ["it already has our check", () => github.hasCheckRun.mockResolvedValue(true)],
  ["its scan is still running", () => db.getScansForCommit.mockResolvedValue([{status: "pending"}])],
  ["the plan has no required check", () => db.getInstalledRepos.mockResolvedValue([repo({org: {plan: "starter", subscription_status: "active"}})])],
])("leaves a PR alone when %s", async (_why, given) => {
  given();
  await expect(run(NOW)).resolves.toBe(0);
  nothingPosted();
});

it("posts a finished scan's result, from the PR it ran on, without scanning again", async () => {
  db.getScansForCommit.mockResolvedValue([
    {repo_id: "r1", trigger_ref: "5", status: "failed", failure_reason: "pipeline_error"},
    {repo_id: "r1", trigger_ref: "5", status: "complete", failure_reason: null},
  ]);
  await run(NOW);
  expect(pullRequest.postStoredResult).toHaveBeenCalledWith({fullName: "acme/app", headSha: "abc", installationId: 42, repoId: "r1", prNumber: 5});
  expect(pullRequest.handlePR).not.toHaveBeenCalled();
});

it.each(["pipeline_error", "quota_exceeded"])("asks for a re-run after %s instead of scanning by itself", async (failure_reason) => {
  db.getScansForCommit.mockResolvedValue([{repo_id: "r1", trigger_ref: "7", status: "failed", failure_reason}]);
  await run(NOW);
  expect(github.postIncompleteCheckRun).toHaveBeenCalledWith("acme/app", "abc", 42, false);
  expect(pullRequest.handlePR).not.toHaveBeenCalled();
});

it("lets a long-inactive PR through unscanned, and says so", async () => {
  github.listOpenPRs.mockResolvedValue([pr({updated_at: ago(15 * DAY)})]);
  await run(NOW);
  expect(github.postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc", 42, "inactive_pr");
  expect(pullRequest.handlePR).not.toHaveBeenCalled();
});

it("gives an old dependency bot PR its usual answer", async () => {
  github.listOpenPRs.mockResolvedValue([pr({updated_at: ago(15 * DAY), user: {login: "dependabot[bot]", type: "Bot"}})]);
  await run(NOW);
  expect(pullRequest.handlePR).toHaveBeenCalledTimes(1);
});

it("never scans or blocks for a lapsed subscription", async () => {
  db.getInstalledRepos.mockResolvedValue([repo({org: {plan: "pro", subscription_status: "past_due"}})]);
  await run(NOW);
  expect(github.postSkippedCheckRun).toHaveBeenCalledWith("acme/app", "abc", 42, "subscription_inactive");
  expect(pullRequest.handlePR).not.toHaveBeenCalled();
});

it("looks a commit up once it has a check, then not again until a push", async () => {
  await run(NOW);
  github.hasCheckRun.mockResolvedValue(true);
  await run(NOW);
  await run(NOW);
  expect(github.hasCheckRun).toHaveBeenCalledTimes(2);

  github.listOpenPRs.mockResolvedValue([pr({head: {sha: "def", ref: "feature"}})]);
  await run(NOW);
  expect(github.hasCheckRun).toHaveBeenCalledTimes(3);
  expect(pullRequest.handlePR).toHaveBeenCalledTimes(1);
});

it("keeps going after a PR or a repo fails, and retries it next time", async () => {
  db.getInstalledRepos.mockResolvedValue([repo({id: "gone", full_name: "acme/gone"}), repo()]);
  github.listOpenPRs.mockImplementation(async (name: string) => {
    if (name === "acme/gone") throw new Error("Not Found");
    return [pr(), pr({number: 8, head: {sha: "def", ref: "other"}})];
  });
  pullRequest.handlePR.mockRejectedValueOnce(new Error("down"));
  await expect(run(NOW)).resolves.toBe(1);
  await expect(run(NOW)).resolves.toBe(2);
});

// Makes this file a module, so its names stay its own.
export {};
