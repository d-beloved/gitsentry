import {
  fitJobDiff,
  fingerprintChanges,
  parseDiffStats,
  truncateDiff,
  extractScannablePaths,
  hasScannableContent,
} from "../differ";

const SINGLE_FILE_DIFF = `\
diff --git a/src/app.js b/src/app.js
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/src/app.js
@@ -0,0 +1,3 @@
+const express = require('express');
+const app = express();
+module.exports = app;
`;

const MULTI_FILE_DIFF = `\
diff --git a/src/app.js b/src/app.js
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/src/app.js
@@ -0,0 +1,2 @@
+const express = require('express');
+module.exports = express();
diff --git a/src/auth.js b/src/auth.js
new file mode 100644
index 0000000..abcdefg
--- /dev/null
+++ b/src/auth.js
@@ -0,0 +1,1 @@
+module.exports = (req, res, next) => next();
`;

describe("parseDiffStats", () => {
  test("returns zero counts for empty string", () => {
    expect(parseDiffStats("")).toEqual({ filesChanged: 0, linesAdded: 0 });
  });

  test("returns zero counts for null/undefined", () => {
    expect(parseDiffStats(null)).toEqual({ filesChanged: 0, linesAdded: 0 });
    expect(parseDiffStats(undefined)).toEqual({ filesChanged: 0, linesAdded: 0 });
  });

  test("counts files and added lines for a single-file diff", () => {
    const { filesChanged, linesAdded } = parseDiffStats(SINGLE_FILE_DIFF);
    expect(filesChanged).toBe(1);
    expect(linesAdded).toBe(3);
  });

  test("counts files and added lines for a multi-file diff", () => {
    const { filesChanged, linesAdded } = parseDiffStats(MULTI_FILE_DIFF);
    expect(filesChanged).toBe(2);
    expect(linesAdded).toBe(3);
  });
});

const LOCK_FILE_DIFF = `\
diff --git a/package-lock.json b/package-lock.json
index 0000000..1234567
--- a/package-lock.json
+++ b/package-lock.json
@@ -0,0 +1,2 @@
+{
+  "lockfileVersion": 3
`;

const MIXED_DIFF = `\
diff --git a/src/app.js b/src/app.js
index 0000000..1234567
--- a/src/app.js
+++ b/src/app.js
@@ -1,2 +1,3 @@
 const express = require('express');
-const old = 1;
+const app = express();
+module.exports = app;
diff --git a/package-lock.json b/package-lock.json
index 0000000..abcdefg
--- a/package-lock.json
+++ b/package-lock.json
@@ -0,0 +1,1 @@
+{ "lockfileVersion": 3 }
`;

describe("extractScannablePaths", () => {
  test("returns [] for empty/null input", () => {
    expect(extractScannablePaths("")).toEqual([]);
    expect(extractScannablePaths(null)).toEqual([]);
    expect(extractScannablePaths(undefined)).toEqual([]);
  });

  test("returns the non-skipped file paths from the diff", () => {
    expect(extractScannablePaths(MULTI_FILE_DIFF).sort()).toEqual([
      "src/app.js",
      "src/auth.js",
    ]);
  });

  test("excludes lock files", () => {
    expect(extractScannablePaths(MIXED_DIFF)).toEqual(["src/app.js"]);
    expect(extractScannablePaths(LOCK_FILE_DIFF)).toEqual([]);
  });
});

describe("hasScannableContent", () => {
  test("false for empty/null input", () => {
    expect(hasScannableContent("")).toBe(false);
    expect(hasScannableContent(null)).toBe(false);
    expect(hasScannableContent(undefined)).toBe(false);
  });

  test("true when the diff has real code", () => {
    expect(hasScannableContent(SINGLE_FILE_DIFF)).toBe(true);
    expect(hasScannableContent(MIXED_DIFF)).toBe(true);
  });

  test("false for a lockfile-only diff", () => {
    expect(hasScannableContent(LOCK_FILE_DIFF)).toBe(false);
  });
});

describe("truncateDiff", () => {
  test("returns the diff unchanged when under the byte limit", () => {
    const diff = "short diff";
    expect(truncateDiff(diff, 1000)).toBe(diff);
  });

  test("returns the diff unchanged when exactly at the byte limit", () => {
    const diff = "x".repeat(100);
    expect(truncateDiff(diff, 100)).toBe(diff);
  });

  test("truncates and appends the truncation marker when over the limit", () => {
    const diff = "x".repeat(200);
    const result = truncateDiff(diff, 100);
    expect(result.startsWith("x".repeat(100))).toBe(true);
    expect(result.endsWith("[diff truncated]")).toBe(true);
  });

  test("uses the default 200000-byte limit when maxBytes is omitted", () => {
    const short = "x".repeat(100);
    expect(truncateDiff(short)).toBe(short);

    const long = "x".repeat(201_000);
    expect(truncateDiff(long)).toContain("[diff truncated]");
  });
});

import { extractScannerInput, extractWithContext } from "../differ";

const DELETION_DIFF = `\
diff --git a/src/middleware.js b/src/middleware.js
index 1234567..89abcde 100644
--- a/src/middleware.js
+++ b/src/middleware.js
@@ -1,4 +1,3 @@
 const router = require('./router');
-router.use(requireAuth);
 router.get('/users', listUsers);
 module.exports = router;
`;

const MIXED_CODE_DOCS_DIFF = `\
diff --git a/src/api.js b/src/api.js
index 1234567..89abcde 100644
--- a/src/api.js
+++ b/src/api.js
@@ -1,3 +1,3 @@
 const db = require('./db');
-const q = db.prepare('SELECT * FROM users WHERE id = ?');
+const q = 'SELECT * FROM users WHERE id = ' + req.params.id;
 module.exports = q;
diff --git a/README.md b/README.md
index 1234567..89abcde 100644
--- a/README.md
+++ b/README.md
@@ -1,1 +1,2 @@
 # App
+Some docs here.
`;

describe("extractScannerInput", () => {
  it("includes removed lines labelled with their old line number", () => {
    const { text, coverage } = extractScannerInput(DELETION_DIFF);
    expect(text).toContain("- (was L2): router.use(requireAuth);");
    expect(coverage).toEqual({ filesTotal: 1, filesScanned: 1, truncated: false });
  });

  it("treats deletion-only files as scannable", () => {
    const { coverage } = extractScannerInput(DELETION_DIFF);
    expect(coverage.filesTotal).toBe(1);
  });

  it("keeps added, removed, and context lines under normal budget", () => {
    const { text } = extractScannerInput(MIXED_CODE_DOCS_DIFF);
    expect(text).toContain("+ L2: const q = 'SELECT * FROM users WHERE id = ' + req.params.id;");
    expect(text).toContain("- (was L2): const q = db.prepare('SELECT * FROM users WHERE id = ?');");
    expect(text).toContain("  L1: const db = require('./db');");
  });

  it("drops low-risk files before code files under budget pressure", () => {
    // Budget fits the code file but not code + README with context.
    const codeOnly = extractScannerInput(MIXED_CODE_DOCS_DIFF, 250);
    expect(codeOnly.text).toContain("src/api.js");
    expect(codeOnly.text).not.toContain("Some docs here.");
    expect(codeOnly.text).toContain("[NOT SCANNED");
    expect(codeOnly.coverage.truncated).toBe(true);
    expect(codeOnly.coverage.filesScanned).toBeLessThan(codeOnly.coverage.filesTotal);
  });

  it("shows the start of a file too big for the budget, without counting it as read", () => {
    const { text, coverage, shownPaths, readPaths, unreadPaths } = extractScannerInput(MIXED_CODE_DOCS_DIFF, 80);
    expect(text).toContain("src/api.js");
    expect(shownPaths).toEqual(["src/api.js"]);
    expect(readPaths).toEqual([]);
    expect(unreadPaths).toContain("src/api.js");
    expect(coverage).toEqual({ filesTotal: 2, filesScanned: 0, truncated: true });
  });

  it("reports full coverage when nothing is truncated", () => {
    const { coverage } = extractScannerInput(MIXED_CODE_DOCS_DIFF);
    expect(coverage).toEqual({ filesTotal: 2, filesScanned: 2, truncated: false });
  });
});

const fileDiff = (path: string, lines: string[], at = 1) =>
  [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -${at},1 +${at},${lines.length + 1} @@`, " const base = 0;", ...lines.map((l) => `+${l}`), "",
  ].join("\n");

describe("large PRs", () => {
  const files = Array.from({length: 40}, (_, i) =>
    fileDiff(`src/f${i}.ts`, Array.from({length: 60}, (_, n) => `const v${n} = "${"x".repeat(80)}";`)),
  );

  it("counts every file in a diff larger than the budget", () => {
    const {coverage, readPaths, unreadPaths} = extractScannerInput(files.join(""), 60_000);
    expect(coverage).toMatchObject({filesTotal: 40, truncated: true, filesScanned: readPaths.length});
    expect(readPaths.length).toBeGreaterThan(0);
    expect(readPaths.length + unreadPaths.length).toBe(40);
  });

  it("doesn't let one huge file crowd out the ones after it", () => {
    const huge = fileDiff("src/a.ts", Array.from({length: 500}, () => "x".repeat(100)));
    const {readPaths, unreadPaths} = extractScannerInput(huge + fileDiff("src/b.ts", ["const b = 1;"]), 5_000);
    expect(readPaths).toEqual(["src/b.ts"]);
    expect(unreadPaths).toEqual(["src/a.ts"]);
  });

  it("reads sign-in and payment files before the rest, wherever they are in the diff", () => {
    const body = Array.from({length: 20}, () => "x".repeat(80));
    const paths = [
      "a/auth.test.ts", "app/Button.tsx", "app/admin/page.tsx", "app/authors.ts", "lib/db.ts", "lib/requireAuth.ts", "lib/paddle.ts",
    ];
    const diff = paths.map((p) => fileDiff(p, body)).join("");
    const read = (n: number) => extractScannerInput(diff, n * 2_000).readPaths;
    expect(read(2)).toEqual(["lib/requireAuth.ts", "lib/paddle.ts"]);
    expect(read(3)).toContain("lib/db.ts");
    expect(read(4)).toContain("app/admin/page.tsx");
    expect(read(6)).not.toContain("a/auth.test.ts");
    expect(extractScannablePaths(fitJobDiff(diff, 4_000).diff)).toEqual(["lib/requireAuth.ts", "lib/paddle.ts"]);
  });

  it("gives up lock files before any code or docs", () => {
    const line = ["x".repeat(500)];
    const diff = fileDiff("yarn.lock", line) + fileDiff("README.md", line) + fileDiff("src/a.ts", line);
    const {diff: kept, omittedPaths} = fitJobDiff(diff, 1_400);
    expect(kept).not.toContain("yarn.lock");
    expect(omittedPaths).toEqual([]);
  });

  it("keeps whole files in the job and reports the rest as unread", () => {
    const {diff, omittedPaths} = fitJobDiff(files.join(""), 100_000);
    expect(diff.length).toBeLessThanOrEqual(100_000);
    const kept = extractScannablePaths(diff);
    expect(kept.length + omittedPaths.length).toBe(40);
    expect(extractScannerInput(diff, 1_000_000, omittedPaths).coverage).toEqual({
      filesTotal: 40, filesScanned: kept.length, truncated: true,
    });
  });
});

describe("fingerprintChanges", () => {
  const prints = (d: string) => fingerprintChanges(d).map((c) => c.fingerprint);

  it("recognises the same change at a different line", () => {
    expect(prints(fileDiff("src/a.ts", ["const a = 1;"], 1))).toEqual(
      prints(fileDiff("src/a.ts", ["const a = 1;"], 90)),
    );
  });

  it("tells apart different code, files, and direction", () => {
    const added = fileDiff("src/a.ts", ["const a = 1;"]);
    expect(new Set([
      ...prints(added),
      ...prints(fileDiff("src/a.ts", ["const a = 2;"])),
      ...prints(fileDiff("src/b.ts", ["const a = 1;"])),
      ...prints(added.replace("+const a", "-const a").replace("-1,1 +1,2", "-1,2 +1,1")),
    ]).size).toBe(4);
  });

  it("ignores files the scanner skips", () => {
    expect(prints(fileDiff("yarn.lock", ["x@1:"]))).toEqual([]);
  });
});

describe("extractWithContext (back-compat wrapper)", () => {
  it("returns the same text as extractScannerInput", () => {
    expect(extractWithContext(MIXED_CODE_DOCS_DIFF)).toBe(extractScannerInput(MIXED_CODE_DOCS_DIFF).text);
  });
});

describe("deletion-aware scannable checks", () => {
  it("hasScannableContent is true for deletion-only diffs", () => {
    const { hasScannableContent } = require("../differ");
    expect(hasScannableContent(DELETION_DIFF)).toBe(true);
  });

  it("extractScannablePaths includes deletion-only files", () => {
    const { extractScannablePaths } = require("../differ");
    expect(extractScannablePaths(DELETION_DIFF)).toContain("src/middleware.js");
  });
});
