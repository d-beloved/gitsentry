jest.mock("../../db/queries", () => ({
  getEndedPlanOrgs: jest.fn(),
  getProtectedRepos: jest.fn(),
  endGivenPlan: jest.fn(),
}));
jest.mock("../github", () => ({removeBranchProtection: jest.fn()}));

import {endGivenPlans} from "../planEnds";
import {endGivenPlan, getEndedPlanOrgs, getProtectedRepos} from "../../db/queries";
import {removeBranchProtection} from "../github";

const NOW = new Date("2026-08-15T12:00:00Z");
const org = (over = {}) => ({id: "o1", login: "acme", plan: "pro", plan_ends_at: "2026-08-15T11:30:00Z", ...over});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  (getEndedPlanOrgs as jest.Mock).mockResolvedValue([org()]);
  (getProtectedRepos as jest.Mock).mockResolvedValue([
    {full_name: "acme/api", installation_id: 7, default_branch: "main", protected_branches: {dev: true, staging: "off"}},
  ]);
  (endGivenPlan as jest.Mock).mockResolvedValue(true);
  (removeBranchProtection as jest.Mock).mockResolvedValue(undefined);
});

it("takes our check off every branch before a Pro plan ends", async () => {
  expect(await endGivenPlans(NOW)).toBe(1);
  expect((removeBranchProtection as jest.Mock).mock.calls).toEqual([["acme/api", "main", 7], ["acme/api", "dev", 7]]);
  expect((removeBranchProtection as jest.Mock).mock.invocationCallOrder[1])
    .toBeLessThan((endGivenPlan as jest.Mock).mock.invocationCallOrder[0]);
});

it("leaves GitHub alone for Starter, which has no required check", async () => {
  (getEndedPlanOrgs as jest.Mock).mockResolvedValue([org({plan: "starter"})]);
  expect(await endGivenPlans(NOW)).toBe(1);
  expect(removeBranchProtection).not.toHaveBeenCalled();
});

it("waits for the next pass when a branch fails, but only for a day", async () => {
  (removeBranchProtection as jest.Mock).mockRejectedValue(new Error("502"));
  expect(await endGivenPlans(NOW)).toBe(0);
  expect(endGivenPlan).not.toHaveBeenCalled();

  (getEndedPlanOrgs as jest.Mock).mockResolvedValue([org({plan_ends_at: "2026-08-14T11:00:00Z"})]);
  expect(await endGivenPlans(NOW)).toBe(1);
});

it("carries on with other orgs after one fails", async () => {
  (getEndedPlanOrgs as jest.Mock).mockResolvedValue([org({plan: "starter"}), org({id: "o2", plan: "starter"})]);
  (endGivenPlan as jest.Mock).mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce(true);
  expect(await endGivenPlans(NOW)).toBe(1);
});
