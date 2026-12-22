// Webhooks a firewall refused are read back from GitHub's log and handled once.

const github = {listHookDeliveries: jest.fn(), getHookPayload: jest.fn(), getPullRequestPayload: jest.fn()};
const handlePR = jest.fn();
const handleIssueComment = jest.fn();
const claimed = new Set<string>();
jest.mock("../../lib/github", () => github);
jest.mock("../pullRequest", () => ({handlePR}));
jest.mock("../checkRun", () => ({handleCheckRun: jest.fn()}));
jest.mock("../installation", () => ({handleInstallation: jest.fn()}));
jest.mock("../installationRepositories", () => ({handleInstallationRepositories: jest.fn()}));
jest.mock("../repository", () => ({handleRepository: jest.fn()}));
jest.mock("../githubAppAuthorization", () => ({handleGithubAppAuthorization: jest.fn()}));
jest.mock("../issueComment", () => ({handleIssueComment}));
jest.mock("../../db/queries", () => ({
  claimWebhookKey: jest.fn(async (key: string) => !claimed.has(key) && !!claimed.add(key)),
  releaseWebhookKey: jest.fn(async (key: string) => void claimed.delete(key)),
}));

const NOW = Date.parse("2030-01-02T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

let id = 0;
const delivery = (over: Record<string, unknown> = {}) => ({
  id: String(++id), guid: `g-${id}`, delivered_at: minutesAgo(5), status_code: 403, event: "pull_request", action: "opened", ...over,
});
const log = (...deliveries: unknown[]) => github.listHookDeliveries.mockResolvedValue({deliveries});

let recover: (now?: number) => Promise<number>;

beforeEach(async () => {
  jest.clearAllMocks();
  jest.resetModules();
  claimed.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  github.getHookPayload.mockResolvedValue({
    action: "opened",
    pull_request: {number: 7, head: {sha: "abc"}, title: "old title"},
    repository: {full_name: "acme/app"},
    installation: {id: 42},
  });
  github.getPullRequestPayload.mockResolvedValue({number: 7, state: "open", head: {sha: "abc"}, title: "new title"});
  handlePR.mockResolvedValue(undefined);
  ({recoverMissedDeliveries: recover} = await import("../missedDeliveries"));
});

afterEach(() => jest.restoreAllMocks());

describe("recoverMissedDeliveries", () => {
  it("handles a refused PR event once, with the PR as it is now", async () => {
    log(delivery());

    await expect(recover(NOW)).resolves.toBe(1);
    await expect(recover(NOW + 60_000)).resolves.toBe(0);

    expect(handlePR).toHaveBeenCalledTimes(1);
    expect(handlePR).toHaveBeenCalledWith(
      expect.objectContaining({action: "opened", pull_request: expect.objectContaining({title: "new title"})}),
    );
  });

  it.each([403, 413, 429, 500, 502, 0])("recovers a delivery that ended with %i", async (status_code) => {
    log(delivery({status_code}));
    await expect(recover(NOW)).resolves.toBe(1);
  });

  it.each([
    ["it was delivered", {status_code: 202}],
    ["its signature was refused", {status_code: 401}],
    ["it is an install event", {event: "installation", action: "deleted"}],
    ["the PR was closed", {action: "closed"}],
    ["it is over three days old", {delivered_at: minutesAgo(73 * 60)}],
    ["it is a comment over an hour old", {event: "issue_comment", action: "created", delivered_at: minutesAgo(61)}],
  ])("leaves a delivery alone when %s", async (_why, over) => {
    log(delivery(over));

    await expect(recover(NOW)).resolves.toBe(0);

    expect(github.getHookPayload).not.toHaveBeenCalled();
  });

  it("skips a delivery that got through another way", async () => {
    claimed.add("delivery:g-same");
    log(delivery({guid: "g-same"}));
    await expect(recover(NOW)).resolves.toBe(0);
    expect(handlePR).not.toHaveBeenCalled();
  });

  it.each([
    ["has a newer commit", {state: "open", head: {sha: "def"}}],
    ["is no longer open", {state: "closed", head: {sha: "abc"}}],
  ])("does not scan when the PR %s", async (_why, current) => {
    github.getPullRequestPayload.mockResolvedValue(current);
    log(delivery());
    await expect(recover(NOW)).resolves.toBe(0);
    expect(handlePR).not.toHaveBeenCalled();
  });

  it("tries again next pass when handling fails", async () => {
    handlePR.mockRejectedValueOnce(new Error("boom"));
    log(delivery());
    await expect(recover(NOW)).resolves.toBe(0);
    await expect(recover(NOW + 60_000)).resolves.toBe(1);
  });

  it("keeps trying a failed one after the log has moved on, then gives up", async () => {
    github.getHookPayload.mockRejectedValue(new Error("down"));
    log(delivery());
    await recover(NOW);
    log();
    for (let m = 1; m <= 20; m++) await recover(NOW + m * 60_000);
    expect(github.getHookPayload).toHaveBeenCalledTimes(10);
  });

  it("recovers a failed one on a later try", async () => {
    github.getHookPayload.mockRejectedValueOnce(new Error("down"));
    log(delivery());
    await expect(recover(NOW)).resolves.toBe(0);
    log();
    await expect(recover(NOW + 30 * 60_000)).resolves.toBe(1);
    await expect(recover(NOW + 31 * 60_000)).resolves.toBe(0);
  });

  it("reads back three days at first, then only what is new, oldest first", async () => {
    const [newer, older] = [delivery({delivered_at: minutesAgo(5)}), delivery({delivered_at: minutesAgo(600)})];
    github.listHookDeliveries
      .mockResolvedValueOnce({deliveries: [newer], next: "page2"})
      .mockResolvedValueOnce({deliveries: [older], next: "page3"})
      .mockResolvedValueOnce({deliveries: [delivery({delivered_at: minutesAgo(74 * 60)})], next: "page4"});
    await expect(recover(NOW)).resolves.toBe(2);
    expect(github.listHookDeliveries.mock.calls.map(([c]) => c)).toEqual([undefined, "page2", "page3"]);
    expect(github.getHookPayload.mock.calls.map(([d]) => d)).toEqual([older.id, newer.id]);

    github.listHookDeliveries.mockClear().mockResolvedValue({deliveries: [older], next: "page2"});
    await recover(NOW + 60_000);
    expect(github.listHookDeliveries).toHaveBeenCalledTimes(1);
  });
});
