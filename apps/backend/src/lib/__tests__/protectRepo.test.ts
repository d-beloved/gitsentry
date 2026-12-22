let saved: Record<string, unknown> = {};
jest.mock("../../db/queries", () => ({
  getProtectedBranches: jest.fn(async () => ({...saved})),
  saveProtectedBranches: jest.fn(async (_repo: string, next: Record<string, unknown>) => { saved = next; }),
  saveDefaultBranch: jest.fn(),
}));
jest.mock("../github", () => ({
  setupBranchProtection: jest.fn().mockResolvedValue("main"),
  existingBranches: jest.fn(),
  protectBranch: jest.fn(),
}));

import {protectRepo} from "../branchProtection";
import {existingBranches, protectBranch} from "../github";

const exist = (...live: string[]) =>
  (existingBranches as jest.Mock).mockImplementation(async (_r: string, names: string[]) =>
    names.filter((n) => live.includes(n)));
const protectedNow = () => (protectBranch as jest.Mock).mock.calls.map(([, branch]) => branch);

beforeEach(() => {
  jest.clearAllMocks();
  saved = {};
  (protectBranch as jest.Mock).mockResolvedValue(true);
});

it("protects the shared branches a repo has, never a feature branch", async () => {
  exist("main", "dev", "staging", "production", "feat/dev");
  await protectRepo("acme/app", 42);
  expect(protectedNow()).toEqual(["dev", "staging", "production"]);
  expect(saved).toEqual({dev: true, staging: true, production: true});
});

it("leaves alone a branch the team turned off or already chose", async () => {
  saved = {dev: "off", staging: true};
  exist("dev", "staging", "prod");
  await protectRepo("acme/app", 42);
  expect(protectedNow()).toEqual(["prod"]);
  expect(saved).toEqual({dev: "off", staging: true, prod: true});
});

it("tries again next time when GitHub refuses", async () => {
  exist("dev");
  (protectBranch as jest.Mock).mockRejectedValue(new Error("no access"));
  await expect(protectRepo("acme/app", 42)).rejects.toThrow("no access");
  expect(saved).toEqual({});
});
