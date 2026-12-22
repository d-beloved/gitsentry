// The required check goes on the default branch only, and never replaces a repo's own rules.

const request = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request})})),
}));

import {setupBranchProtection} from "../github";

const CHECK = "Gitsentry Security Scan";
const PROTECTION = "/repos/{owner}/{repo}/branches/{branch}/protection";

function github(protection: () => unknown): void {
  request.mockImplementation(async (route: string) => {
    if (route === "GET /repos/{owner}/{repo}") return {data: {default_branch: "trunk"}};
    if (route === `GET ${PROTECTION}`) return {data: protection()};
    return {data: {}};
  });
}

const writes = () => request.mock.calls.filter(([route]) => !route.startsWith("GET "));

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "test";
  request.mockReset();
});

describe("setupBranchProtection", () => {
  it("protects the default branch when it has no protection", async () => {
    github(() => {
      throw Object.assign(new Error("Branch not protected"), {status: 404});
    });

    await expect(setupBranchProtection("acme/app", 42)).resolves.toBe("trunk");

    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe(`PUT ${PROTECTION}`);
    expect(writes()[0][1]).toMatchObject({
      branch: "trunk",
      required_status_checks: {strict: false, contexts: [CHECK]},
    });
  });

  it("adds only our check when the branch already has rules", async () => {
    github(() => ({required_status_checks: {contexts: ["build"]}}));

    await setupBranchProtection("acme/app", 42);

    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe(`POST ${PROTECTION}/required_status_checks/contexts`);
    expect(writes()[0][1]).toMatchObject({branch: "trunk", contexts: [CHECK]});
  });

  it("switches required checks on when the branch has rules but none for checks", async () => {
    github(() => ({required_pull_request_reviews: {}}));

    await setupBranchProtection("acme/app", 42);

    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe(`PATCH ${PROTECTION}/required_status_checks`);
    expect(writes()[0][1]).toMatchObject({branch: "trunk", strict: false, contexts: [CHECK]});
  });

  it("writes nothing when our check is already required", async () => {
    github(() => ({required_status_checks: {contexts: [CHECK]}}));

    await expect(setupBranchProtection("acme/app", 42)).resolves.toBe("trunk");

    expect(writes()).toHaveLength(0);
  });

  it("writes nothing when the current rules can't be read", async () => {
    github(() => {
      throw Object.assign(new Error("Server error"), {status: 502});
    });

    await expect(setupBranchProtection("acme/app", 42)).rejects.toThrow("Server error");

    expect(writes()).toHaveLength(0);
  });
});
