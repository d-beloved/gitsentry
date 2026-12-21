jest.mock("../../db/queries", () => ({
  getExpiredRepos: jest.fn(),
  getRepoFindingsPage: jest.fn(),
  insertTrainingCorpus: jest.fn().mockResolvedValue(undefined),
  deleteExpiredRepo: jest.fn().mockResolvedValue(true),
}));
jest.mock("../notifier", () => ({notifyScanFailure: jest.fn()}));
jest.mock("../github", () => ({
  hasRequiredCheck: jest.fn(),
  postIncompleteCheckRun: jest.fn(),
}));

import {purgeExpiredRepos, toCorpusRow} from "../reaper";
import {
  getExpiredRepos,
  getRepoFindingsPage,
  insertTrainingCorpus,
  deleteExpiredRepo,
  type CorpusSourceFinding,
} from "../../db/queries";

const mockExpired = getExpiredRepos as jest.MockedFunction<typeof getExpiredRepos>;
const mockPage = getRepoFindingsPage as jest.MockedFunction<typeof getRepoFindingsPage>;
const mockInsert = insertTrainingCorpus as jest.MockedFunction<typeof insertTrainingCorpus>;
const mockDelete = deleteExpiredRepo as jest.MockedFunction<typeof deleteExpiredRepo>;

function finding(over: Partial<CorpusSourceFinding> = {}): CorpusSourceFinding {
  return {
    severity: "high",
    category: "injection",
    description: "SQL built from user input",
    fix_suggestion: "Use parameters",
    is_false_positive: null,
    file_path: "src/db/Users.TS",
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockDelete.mockResolvedValue(true);
  mockInsert.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("toCorpusRow", () => {
  it("keeps no repo, path or code, only a language hint", () => {
    expect(toCorpusRow(finding())).toEqual({
      severity: "high",
      category: "injection",
      description: "SQL built from user input",
      fix_suggestion: "Use parameters",
      is_false_positive: false,
      language_hint: "ts",
    });
    expect(toCorpusRow(finding({file_path: null})).language_hint).toBeNull();
  });
});

describe("purgeExpiredRepos", () => {
  it("does nothing when no repo is past purge_after", async () => {
    mockExpired.mockResolvedValue([]);

    expect(await purgeExpiredRepos()).toBe(0);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("archives anonymized findings, then deletes only the expired repos", async () => {
    mockExpired.mockResolvedValue([
      {id: "repo-a", full_name: "old/a"},
      {id: "repo-b", full_name: "old/b"},
    ]);
    mockPage.mockImplementation(async (repoId) =>
      repoId === "repo-a" ? [finding(), finding({severity: "low"})] : [],
    );

    expect(await purgeExpiredRepos()).toBe(2);

    expect(mockInsert).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({severity: "high", language_hint: "ts"}),
      expect.objectContaining({severity: "low"}),
    ]);
    expect(mockDelete.mock.calls.map(([id]) => id)).toEqual(["repo-a", "repo-b"]);
    // Archive happens before the delete that cascades the findings away.
    expect(mockInsert.mock.invocationCallOrder[0]).toBeLessThan(
      mockDelete.mock.invocationCallOrder[0],
    );
  });

  it("pages through more than one page of findings", async () => {
    mockExpired.mockResolvedValue([{id: "repo-a", full_name: "old/a"}]);
    mockPage
      .mockResolvedValueOnce(Array.from({length: 1000}, () => finding()))
      .mockResolvedValueOnce([finding()]);

    await purgeExpiredRepos();

    expect(mockPage).toHaveBeenNthCalledWith(1, "repo-a", 0, 1000);
    expect(mockPage).toHaveBeenNthCalledWith(2, "repo-a", 1000, 1000);
    expect(mockInsert.mock.calls[0][0]).toHaveLength(1001);
  });

  it("keeps a repo whose archive failed, and carries on with the rest", async () => {
    mockExpired.mockResolvedValue([
      {id: "repo-a", full_name: "old/a"},
      {id: "repo-b", full_name: "old/b"},
    ]);
    mockPage.mockResolvedValue([finding()]);
    mockInsert.mockRejectedValueOnce(new Error("insert failed"));

    expect(await purgeExpiredRepos()).toBe(1);
    expect(mockDelete.mock.calls.map(([id]) => id)).toEqual(["repo-b"]);
  });

  it("does not count a repo re-linked before the delete", async () => {
    mockExpired.mockResolvedValue([{id: "repo-a", full_name: "old/a"}]);
    mockPage.mockResolvedValue([]);
    mockDelete.mockResolvedValue(false);

    expect(await purgeExpiredRepos()).toBe(0);
  });
});
