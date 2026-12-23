import type {Finding, ScanJobData} from "../../../../../../packages/scanner-contract/types";

jest.mock("../../ai", () => ({analyzeCode: jest.fn()}));
jest.mock("../../github", () => ({
  postPRReview: jest.fn().mockResolvedValue(123),
  postCheckRun: jest.fn().mockResolvedValue(undefined),
  postCheckProgress: jest.fn().mockResolvedValue(undefined),
  getFileAt: jest.fn(),
  hasRequiredCheck: () => true,
}));
jest.mock("../../branchProtection", () => ({protectRepo: jest.fn().mockResolvedValue(undefined)}));
jest.mock("../../securityContext", () => ({
  resolveSecurityContext: jest.fn().mockResolvedValue({repoSecurityContext: ""}),
}));
jest.mock("../../notifier", () => ({notifyIfNeeded: jest.fn().mockResolvedValue(undefined)}));
jest.mock("../../quotaAlert", () => ({warnIfQuotaLow: jest.fn().mockResolvedValue(undefined)}));
jest.mock("../../../db/queries", () => ({
  saveFindings: jest.fn(async (_id: string, issues: object[]) => issues.map((i) => ({...i, id: "new"}))),
  updateScanStatus: jest.fn().mockResolvedValue(true),
  getOrgByRepoId: jest.fn().mockResolvedValue({id: "org-1", plan: "pro", subscription_status: "active"}),
  tryClaimScan: jest.fn().mockResolvedValue(true),
  getPreviousPRCommentId: jest.fn().mockResolvedValue({commentId: 9, hadFindings: true}),
  getOpenPRFindings: jest.fn(),
  getFindingRefs: jest.fn().mockResolvedValue(new Map()),
  getUnreadPaths: jest.fn().mockResolvedValue([]),
  recordScannedChanges: jest.fn().mockResolvedValue(undefined),
  findScannedChanges: jest.fn().mockResolvedValue(null),
  updateScanCommentId: jest.fn().mockResolvedValue(undefined),
  recordAiUsage: jest.fn().mockResolvedValue(undefined),
  scanQuotaAlreadyClaimed: jest.fn().mockResolvedValue(false),
  markScanQuotaClaimed: jest.fn().mockResolvedValue(undefined),
  markScanStarted: jest.fn().mockResolvedValue(true),
  getScanSettings: jest.fn(),
}));

import {execFileSync} from "child_process";
import {mkdtempSync, rmSync, writeFileSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import {analyzeCode} from "../../ai";
import {getFileAt, postCheckRun, postPRReview} from "../../github";
import {DEFAULT_SCAN_SETTINGS} from "../../repoSettings";
import {findSpans} from "../../unreadIssues";
import {getOpenPRFindings, getScanSettings, updateScanStatus} from "../../../db/queries";
import {processScanJob} from "../scanWorker";

const PATH = "src/api.ts";
const FLAW = "db.query(`select * from users where id = ${id}`);";
const filler = (name: string, count = 30) =>
  Array.from({length: count}, (_, i) => `const ${name}${i} = ${i};`);
const BEFORE = [...filler("top"), "function load(id) {", `  ${FLAW}`, "}", ...filler("end")];
const FLAW_LINE = 32;

const issue = (over: Partial<Finding> = {}): Finding => ({
  id: "old", severity: "high", category: "sql_injection", file_path: PATH, line_number: FLAW_LINE,
  code_snippet: FLAW, description: "Query built from input", fix_suggestion: "Use a parameter", ...over,
});

/** The diff git itself makes, so line numbers and context are real. */
function gitDiff(before: string[], after: string[] | null): string {
  const dir = mkdtempSync(join(tmpdir(), "unread-"));
  try {
    writeFileSync(join(dir, "a"), before.join("\n") + "\n");
    writeFileSync(join(dir, "b"), after ? after.join("\n") + "\n" : "");
    let out = "";
    try {
      execFileSync("git", ["diff", "--no-index", "a", "b"], {cwd: dir});
    } catch (err) {
      out = (err as {stdout: Buffer}).stdout.toString();
    }
    const hunks = out.slice(out.indexOf("@@ "));
    const header = after
      ? `--- a/${PATH}\n+++ b/${PATH}\n`
      : `deleted file mode 100644\n--- a/${PATH}\n+++ /dev/null\n`;
    return `diff --git a/${PATH} b/${PATH}\n${header}${hunks}`;
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

async function push(
  before: string[],
  after: string[] | null,
  open: Finding[],
  over: {job?: Partial<ScanJobData>; result?: object} = {},
) {
  (getOpenPRFindings as jest.Mock).mockResolvedValue(open);
  (getFileAt as jest.Mock).mockResolvedValue(after ? after.join("\n") + "\n" : null);
  (analyzeCode as jest.Mock).mockResolvedValue({
    issues: [], summary: "", paths_read: [PATH], paths_unread: [],
    coverage: {filesTotal: 1, filesScanned: 1, truncated: false}, ...over.result,
  });
  await processScanJob({
    scanId: "scan-1", repoId: "repo-1", repoFullName: "acme/app", diff: gitDiff(before, after),
    context: {repo: "acme/app", branch: "feat", triggerType: "pull_request", author: "dev"},
    installationId: 42, prNumber: 7, commitSha: "abc1234", branch: "feat",
    triggerType: "pull_request", incremental: true, ...over.job,
  } as ScanJobData);
}

const shownOpen = () => ((postCheckRun as jest.Mock).mock.calls[0][3] as Finding[]).map((f) => f.id);
const keptInDb = () => (updateScanStatus as jest.Mock).mock.lastCall[4];
const change = (lines: string[], at: number, ...by: string[]) =>
  [...lines.slice(0, at - 1), ...by, ...lines.slice(at)];

beforeEach(() => {
  jest.clearAllMocks();
  (getScanSettings as jest.Mock).mockResolvedValue(DEFAULT_SCAN_SETTINGS);
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => (console.log as jest.Mock).mockRestore());

describe("a push to one part of a file with an open issue in another", () => {
  it("keeps the issue open and the check failed", async () => {
    await push(BEFORE, change(BEFORE, 2, "const changed = 1;"), [issue()]);

    expect(shownOpen()).toEqual(["old"]);
    expect((postPRReview as jest.Mock).mock.calls[0][3]).toHaveLength(1);
    expect(keptInDb().stillOpen).toEqual(["old"]);
  });

  it("keeps it when the push also raises a new issue in the file", async () => {
    const found = issue({id: undefined, category: "xss", line_number: 2, code_snippet: "el.innerHTML = name;"});
    await push(BEFORE, change(BEFORE, 2, "el.innerHTML = name;"), [issue()], {result: {issues: [found]}});

    expect(shownOpen()).toEqual(["old"]);
  });

  it("keeps it when the same code is fixed in another place", async () => {
    const twice = [...BEFORE, FLAW, ...filler("more")];
    const second = issue({id: "second", line_number: BEFORE.length + 1});
    await push(twice, change(twice, BEFORE.length + 1, "db.query(byId, [id]);"), [issue(), second]);

    expect(shownOpen()).toEqual(["old"]);
  });

  it("keeps it when its recorded line now holds something else", async () => {
    // An earlier push moved the flaw down, so the line on record is not where it is.
    const moved = [...filler("new", 40), ...BEFORE];
    await push(moved, change(moved, FLAW_LINE, "const changed = 1;"), [issue()]);

    expect(shownOpen()).toEqual(["old"]);
  });

  it("clears nothing in the database when the open issues could not be loaded", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (getOpenPRFindings as jest.Mock).mockReset();
    const after = change(BEFORE, 2, "const changed = 1;");
    const run = push(BEFORE, after, []);
    (getOpenPRFindings as jest.Mock).mockRejectedValue(new Error("db down"));
    await run;

    expect(keptInDb().examinedPaths).toEqual([]);
    (console.error as jest.Mock).mockRestore();
  });
});

describe("issues that must still clear", () => {
  const cleared = () => {
    expect(shownOpen()).toEqual([]);
    expect(keptInDb().stillOpen ?? []).toEqual([]);
    expect(keptInDb().examinedPaths).toEqual([PATH]);
  };

  it("clears one whose code was rewritten", async () => {
    await push(BEFORE, change(BEFORE, FLAW_LINE, "  db.query(byId, [id]);"), [issue()]);
    cleared();
  });

  it("clears one fixed by a line added beside it", async () => {
    await push(BEFORE, change(BEFORE, FLAW_LINE - 1, BEFORE[FLAW_LINE - 2], "  id = Number(id);"), [issue()]);
    cleared();
  });

  it("clears one that had moved since it was found", async () => {
    const moved = [...filler("new", 40), ...BEFORE];
    await push(moved, change(moved, FLAW_LINE + 40, "  db.query(byId, [id]);"), [issue()]);
    cleared();
  });

  it("clears one whose code was deleted", async () => {
    await push(BEFORE, [...BEFORE.slice(0, 30), ...BEFORE.slice(33)], [issue()]);
    cleared();
  });

  it("clears everything in a deleted file", async () => {
    await push(BEFORE, null, [issue(), issue({id: "vague", line_number: null, code_snippet: null})]);
    cleared();
  });

  it("replaces one that is found again", async () => {
    const after = change(BEFORE, FLAW_LINE, `  await ${FLAW}`);
    await push(BEFORE, after, [issue()], {result: {issues: [issue({id: undefined, code_snippet: `await ${FLAW}`})]}});
    cleared();
    expect((postCheckRun as jest.Mock).mock.calls[0][2]).toHaveLength(1);
  });

  it("clears by file when the whole PR was scanned", async () => {
    await push(BEFORE, change(BEFORE, 2, "const changed = 1;"), [issue()], {job: {incremental: false}});
    cleared();
    expect(getFileAt).not.toHaveBeenCalled();
  });
});

describe("when the evidence is thin", () => {
  it("keeps an issue seen only as a nearby line when a large push dropped those lines", async () => {
    const after = change(BEFORE, FLAW_LINE - 1, BEFORE[FLAW_LINE - 2], "  id = Number(id);");
    await push(BEFORE, after, [issue()], {result: {coverage: {filesTotal: 1, filesScanned: 1, truncated: true}}});
    expect(shownOpen()).toEqual(["old"]);
  });

  it("goes by line number when the issue has no code to look for", async () => {
    const vague = [issue({id: "near", code_snippet: null}), issue({id: "far", code_snippet: null, line_number: 60})];
    await push(BEFORE, change(BEFORE, FLAW_LINE, "  db.query(byId, [id]);"), vague);
    expect(shownOpen()).toEqual(["far"]);
  });

  it("keeps an issue with neither code nor line", async () => {
    await push(BEFORE, change(BEFORE, 2, "x();"), [issue({code_snippet: null, line_number: null})]);
    expect(shownOpen()).toEqual(["old"]);
  });

  it("without the file, trusts only a match at the recorded line", async () => {
    const after = change(BEFORE, FLAW_LINE, "  db.query(byId, [id]);");
    const run = push(BEFORE, after, [issue(), issue({id: "elsewhere", line_number: 5})]);
    (getFileAt as jest.Mock).mockRejectedValue(new Error("unavailable"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    await run;
    expect(shownOpen()).toEqual(["elsewhere"]);
    (console.error as jest.Mock).mockRestore();
  });
});

describe("leaked secrets", () => {
  const KEY = "AKIA" + "QWERTYUIOPASDFGH";
  const LEAK = change(BEFORE, FLAW_LINE, `  const key = "${KEY}";`);
  const leaked = issue({category: "hardcoded_secret", code_snippet: 'const key = "AKIAQW…[REDACTED]";'});

  it("clears one that was removed, though its stored text is masked", async () => {
    await push(LEAK, change(LEAK, FLAW_LINE, "  const key = process.env.KEY;"), [leaked]);
    expect(shownOpen()).toEqual([]);
  });

  it("keeps one that is still there beside the edit", async () => {
    await push(LEAK, change(LEAK, FLAW_LINE - 1, "function load(id, key) {"), [leaked]);
    expect(shownOpen()).toEqual(["old"]);
  });

  it("matches many masked parts in order, each gap bounded", () => {
    expect(findSpans("k=aa;k=bb;end k=cc;", ["k=", ";k=", ";end"])).toEqual([{start: 0, end: 13}]);
    expect(findSpans(`k=${"a".repeat(500)};`, ["k=", ";"])).toHaveLength(1);
    expect(findSpans(`k=${"a".repeat(501)};`, ["k=", ";"])).toEqual([]);
    expect(findSpans("k=a\nb;", ["k=", ";"])).toEqual([]);
  });

  it("stays fast on a file built to never quite match a snippet full of masks", async () => {
    const hostile = [...BEFORE, "k=a ".repeat(50_000)];
    const masks = `${"k=[REDACTED] ".repeat(25)}never`;
    const started = performance.now();
    await push(hostile, change(hostile, 2, "const changed = 1;"), [{...leaked, code_snippet: masks}]);

    expect(shownOpen()).toEqual(["old"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
