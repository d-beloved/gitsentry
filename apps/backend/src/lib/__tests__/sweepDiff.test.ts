// A sweep looks back 50 commits, and less far when GitHub refuses a comparison that large.

const request = jest.fn();
jest.mock("@octokit/app", () => ({
  App: jest.fn(() => ({getInstallationOctokit: async () => ({request})})),
}));

import {getSweepDiff} from "../github";
import {extractScannerInput} from "../differ";
import {MAX_SWEEP_BYTES} from "../../../../../packages/scanner-contract/constants";

const COMPARE = "GET /repos/{owner}/{repo}/compare/{basehead}";

function github(commits: number, compare: (basehead: string) => string): void {
  request.mockImplementation(async (route: string, params: {basehead: string}) => {
    if (route === COMPARE) return {data: compare(params.basehead)};
    return {data: Array.from({length: commits}, (_, i) => ({sha: `c${i}`}))};
  });
}

const compared = () => request.mock.calls.filter(([r]) => r === COMPARE).map(([, p]) => p.basehead);
const tooLarge = () => Object.assign(new Error("diff too large"), {status: 406});

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = "test";
  request.mockReset();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("getSweepDiff", () => {
  it("compares the last 50 commits of the chosen branch", async () => {
    github(51, () => "diff");

    await expect(getSweepDiff("acme/app", "dev", 42)).resolves.toBe("diff");

    expect(request.mock.calls[0][1]).toMatchObject({sha: "dev", per_page: 51});
    expect(compared()).toEqual(["c50...c0"]);
  });

  it("looks back less far when the comparison is too large", async () => {
    github(51, (basehead) => {
      if (basehead !== "c5...c0") throw tooLarge();
      return "small diff";
    });

    await expect(getSweepDiff("acme/app", "main", 42)).resolves.toBe("small diff");
    expect(compared()).toEqual(["c50...c0", "c20...c0", "c5...c0"]);
  });

  it("covers a short history once, and gives up when even that is too large", async () => {
    github(4, () => {
      throw tooLarge();
    });

    await expect(getSweepDiff("acme/app", "main", 42)).rejects.toThrow("too large");
    expect(compared()).toEqual(["c3...c0"]);
  });

  it("does not retry other errors", async () => {
    github(51, () => {
      throw Object.assign(new Error("boom"), {status: 500});
    });

    await expect(getSweepDiff("acme/app", "main", 42)).rejects.toThrow("boom");
    expect(compared()).toHaveLength(1);
  });
});

it("names the files a sweep had no room for", () => {
  const file = (path: string, lines: number) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n` +
    "+const value = compute(input);\n".repeat(lines);
  const {text, readPaths, unreadPaths} = extractScannerInput(
    file("src/huge.ts", 6000) + file("src/small.ts", 5),
    MAX_SWEEP_BYTES,
  );

  expect(readPaths).toEqual(["src/small.ts"]);
  expect(unreadPaths).toEqual(["src/huge.ts"]);
  expect(text.length).toBeLessThan(MAX_SWEEP_BYTES + 1000);
});
