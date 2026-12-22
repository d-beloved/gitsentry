import {blocksMerge, matchesPath, parseScanSettings, skipRuleFor, withoutIgnored, DEFAULT_SCAN_SETTINGS} from "../repoSettings";

describe("matchesPath", () => {
  it.each([
    ["docs", "docs/a/b.md"],
    ["docs/", "web/docs/a.md"],
    ["*.md", "a/b/README.md"],
    ["*.test.*", "src/x.test.ts"],
    ["/docs", "docs/a.md"],
    ["web/docs", "web/docs/a.md"],
    ["src/**/fixtures", "src/a/b/fixtures/x.json"],
    ["src/**/fixtures", "src/fixtures/x.json"],
    ["**/screenshots/**", "e2e/screenshots/a.png"],
  ])("%s covers %s", (pattern, path) => expect(matchesPath(pattern, path)).toBe(true));

  it.each([
    ["docs", "docsite/a.md"],
    ["/docs", "web/docs/a.md"],
    ["web/docs", "app/web/docs/a.md"],
    ["src/*.ts", "src/a/b.ts"],
    ["*.md", "a.mdx"],
    ["Docs", "docs/a.md"],
  ])("%s does not cover %s", (pattern, path) => expect(matchesPath(pattern, path)).toBe(false));

  it("stays fast on a hostile pattern", () => {
    const start = Date.now();
    matchesPath("*a".repeat(99) + "b", "a".repeat(5000));
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("parseScanSettings", () => {
  it("falls back to the defaults for missing or malformed values", () => {
    for (const raw of [null, undefined, "x", [], {blockOn: "none", ignoredPaths: "docs"}]) {
      expect(parseScanSettings(raw)).toEqual(DEFAULT_SCAN_SETTINGS);
    }
  });

  it("drops patterns that would ignore the whole repo, and negations", () => {
    const {ignoredPaths} = parseScanSettings({ignoredPaths: ["*", "**", "**/*", "*.*", "/", "!docs", " docs "]});
    expect(ignoredPaths).toEqual(["docs"]);
  });
});

it("skips by branch before label, and only on a match", () => {
  const settings = {...DEFAULT_SCAN_SETTINGS, skipTargetBranches: ["main"], skipLabels: ["skip"]};
  expect(skipRuleFor(settings, {targetBranch: "main", labels: ["skip"]})).toBe("skipped_branch");
  expect(skipRuleFor(settings, {targetBranch: "dev", labels: ["SKIP"]})).toBe("skipped_label");
  expect(skipRuleFor(settings, {targetBranch: "maintenance", labels: []})).toBeNull();
});

it("keeps secrets in ignored files", () => {
  const settings = {...DEFAULT_SCAN_SETTINGS, ignoredPaths: ["docs"]};
  const f = (category: string, file_path: string) => ({category, file_path}) as never;
  const kept = withoutIgnored(settings, [f("xss", "docs/a"), f("hardcoded_secret", "docs/a"), f("xss", "src/a")]);
  expect(kept).toHaveLength(2);
});

it("blocks on critical and high only when asked to", () => {
  expect(["critical", "high", "medium", "low"].filter((severity) => blocksMerge("high", {severity}))).toEqual(["critical", "high"]);
  expect(blocksMerge("any", {severity: "low"})).toBe(true);
});
