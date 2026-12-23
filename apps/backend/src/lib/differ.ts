import {createHash} from "crypto";
import parseDiff from "parse-diff";
import { MAX_DIFF_BYTES, MAX_JOB_DIFF_BYTES } from "../../../../packages/scanner-contract/constants";
import type { ScanCoverage } from "../../../../packages/scanner-contract/types";

const SKIP_FILE_PATTERNS = [
  /package-lock\.json$/,
  /yarn\.lock$/,
  /pnpm-lock\.yaml$/,
  /Gemfile\.lock$/,
  /composer\.lock$/,
  /poetry\.lock$/,
  /Cargo\.lock$/,
  /\.min\.(js|css)$/,
  /\.(js|css)\.map$/,
  /\.snap$/,
];

// Degraded first under budget pressure. Config (json/yaml/env) is deliberately
// excluded: config files are a prime home for secrets.
const LOW_RISK_FILE_PATTERNS = [
  /\.(md|mdx|txt|rst|adoc)$/i,
  /\.(css|scss|less|styl)$/i,
  /\.(svg|png|jpe?g|gif|ico|webp|woff2?)$/i,
];

export interface DiffStats {
  filesChanged: number;
  linesAdded: number;
}

export function parseDiffStats(diffText: string | null | undefined): DiffStats {
  if (!diffText) return { filesChanged: 0, linesAdded: 0 };

  let filesChanged = 0;
  let linesAdded = 0;

  try {
    const files = parseDiff(diffText);
    for (const file of files) {
      filesChanged++;
      for (const chunk of file.chunks) {
        for (const change of chunk.changes) {
          if (change.type === "add") linesAdded++;
        }
      }
    }
  } catch {
    // parse-diff can choke on unusual diffs.
  }

  return { filesChanged, linesAdded };
}

export function truncateDiff(diffText: string, maxBytes: number = MAX_DIFF_BYTES): string {
  if (diffText.length <= maxBytes) return diffText;
  return diffText.slice(0, maxBytes) + "\n\n[diff truncated]";
}

type ParsedFile = ReturnType<typeof parseDiff>[number];

/** A deleted file is reported under its old path, not /dev/null. */
export function pathOf(file: ParsedFile): string {
  if (file.to && file.to !== "/dev/null") return file.to;
  return file.from ?? file.to ?? "unknown";
}

function isScannable(file: ParsedFile): boolean {
  if (SKIP_FILE_PATTERNS.some((p) => p.test(pathOf(file)))) return false;
  return file.chunks.some((chunk) =>
    chunk.changes.some((c) => c.type === "add" || c.type === "del"),
  );
}

export interface JobDiff {
  diff: string;
  /** Files left out, or cut short, to keep the job small. Never read in full. */
  omittedPaths: string[];
}

/** Keeps whole files up to the cap, giving up lock files and docs before code. */
export function fitJobDiff(diffText: string, maxBytes: number = MAX_JOB_DIFF_BYTES): JobDiff {
  if (diffText.length <= maxBytes) return { diff: diffText, omittedPaths: [] };

  const files = diffText
    .split(/^(?=diff --git )/m)
    .filter((text) => text.trim())
    .map((text, index) => {
      let file: ParsedFile | undefined;
      try {
        file = parseDiff(text)[0];
      } catch {
        // Treated as code below, so it is kept if it fits.
      }
      const path = file ? pathOf(file) : "unknown";
      const scannable = file ? isScannable(file) : true;
      const priority = !scannable ? 2 : isLowRisk(path) ? 1 : 0;
      return { text, index, path, scannable, priority };
    });

  const kept = new Set<number>();
  const omittedPaths: string[] = [];
  let used = 0;
  for (const f of [...files].sort((a, b) => a.priority - b.priority || a.index - b.index)) {
    if (used + f.text.length <= maxBytes) {
      kept.add(f.index);
      used += f.text.length;
    } else if (f.scannable) {
      omittedPaths.push(f.path);
    }
  }

  const diff = kept.size
    ? files.filter((f) => kept.has(f.index)).map((f) => f.text).join("")
    : diffText.slice(0, maxBytes);
  return { diff, omittedPaths };
}

export interface SplitDiff {
  kept: string;
  ignored: string;
  ignoredPaths: string[];
  /** Ignored files with removed lines, which may be the fix for a secret found earlier. */
  ignoredWithRemovals: string[];
}

/** Separates the files a team chose to ignore. A file whose path can't be read is kept. */
export function splitIgnored(diffText: string, isIgnored: (path: string) => boolean): SplitDiff {
  const kept: string[] = [];
  const ignored: string[] = [];
  const ignoredPaths: string[] = [];
  const ignoredWithRemovals: string[] = [];
  for (const text of diffText.split(/^(?=diff --git )/m)) {
    let file: ParsedFile | undefined;
    try {
      file = parseDiff(text)[0];
    } catch {
      // Kept below.
    }
    if (!file || !isIgnored(pathOf(file))) {
      kept.push(text);
      continue;
    }
    ignored.push(text);
    ignoredPaths.push(pathOf(file));
    if (file.chunks.some((c) => c.changes.some((l) => l.type === "del"))) {
      ignoredWithRemovals.push(pathOf(file));
    }
  }
  return {kept: kept.join(""), ignored: ignored.join(""), ignoredPaths, ignoredWithRemovals};
}

export interface ChangeFingerprint {
  path: string;
  fingerprint: string;
}

/** One per hunk: the same edit with the same surrounding lines, wherever it now sits in the file. */
export function fingerprintChanges(diffText: string | null | undefined): ChangeFingerprint[] {
  if (!diffText) return [];
  const seen = new Map<string, ChangeFingerprint>();
  try {
    for (const file of parseDiff(diffText)) {
      if (!isScannable(file)) continue;
      const path = pathOf(file);
      for (const chunk of file.chunks) {
        if (!chunk.changes.some((c) => c.type !== "normal")) continue;
        const lines = chunk.changes.map((c) => c.content.trimEnd());
        const fingerprint = createHash("sha256")
          .update([path, ...lines].join("\n"))
          .digest("hex")
          .slice(0, 32);
        seen.set(fingerprint, { path, fingerprint });
      }
    }
  } catch {
    return [];
  }
  return [...seen.values()];
}

interface FileBlock {
  path: string;
  lowRisk: boolean;
  full: string;
  /** Added + removed lines only, no context. */
  compact: string;
}

function isLowRisk(path: string): boolean {
  return LOW_RISK_FILE_PATTERNS.some((p) => p.test(path));
}

function buildFileBlocks(diffText: string): FileBlock[] {
  const blocks: FileBlock[] = [];
  const files = parseDiff(diffText);

  for (const file of files) {
    if (!isScannable(file)) continue;
    const filePath = pathOf(file);

    const full: string[] = [`=== ${filePath} ===`];
    const compact: string[] = [`=== ${filePath} ===`];

    for (const chunk of file.chunks) {
      full.push(chunk.content); // @@ hunk header
      compact.push(chunk.content);
      for (const change of chunk.changes) {
        if (change.type === "add") {
          const line = `+ L${change.ln}: ${change.content.slice(1)}`;
          full.push(line);
          compact.push(line);
        } else if (change.type === "del") {
          // Old line number: lets the model flag deleted security controls.
          const line = `- (was L${change.ln}): ${change.content.slice(1)}`;
          full.push(line);
          compact.push(line);
        } else if (change.type === "normal") {
          // ln2 = line number in the new file.
          const ln = (change as { ln2?: number; ln1?: number }).ln2 ?? (change as { ln1?: number }).ln1 ?? "";
          full.push(`  L${ln}: ${change.content.slice(1)}`);
        }
      }
    }

    blocks.push({
      path: filePath,
      lowRisk: isLowRisk(filePath),
      full: full.join("\n"),
      compact: compact.join("\n"),
    });
  }

  return blocks;
}

export interface ExtractedDiff {
  text: string;
  coverage: ScanCoverage;
  /** Files that appear in the text at all, whole or cut short. */
  shownPaths: string[];
  /** Files whose every changed line is in the text. */
  readPaths: string[];
  /** Files left out or cut short. */
  unreadPaths: string[];
  /** False when the diff could not be parsed, so the paths are unknown. */
  parsed: boolean;
}

/** Over budget, degrades by priority instead of slicing bytes; dropped files are named and reported. */
export function extractScannerInput(
  diffText: string | null | undefined,
  maxBytes: number = MAX_DIFF_BYTES,
  omittedPaths: string[] = [],
): ExtractedDiff {
  let blocks: FileBlock[] = [];
  try {
    if (diffText) blocks = buildFileBlocks(diffText);
  } catch {
    // parse-diff can choke on unusual diffs; fall back to the raw diff.
    return {
      text: diffText!.slice(0, maxBytes),
      coverage: { filesTotal: 0, filesScanned: 0, truncated: diffText!.length > maxBytes },
      shownPaths: [],
      readPaths: [],
      unreadPaths: [...new Set(omittedPaths)],
      parsed: false,
    };
  }

  const allPaths = [...new Set([...blocks.map((b) => b.path), ...omittedPaths])];
  const finish = (
    rendered: string[],
    seen: FileBlock[],
    truncated: boolean,
    cutShort: string[] = [],
  ): ExtractedDiff => {
    const incomplete = new Set([...omittedPaths, ...cutShort]);
    const shown = new Set(seen.map((b) => b.path));
    const readPaths = [...shown].filter((p) => !incomplete.has(p));
    const read = new Set(readPaths);
    return {
      text: withDroppedNote(rendered, allPaths.filter((p) => !shown.has(p))),
      coverage: {
        filesTotal: allPaths.length,
        filesScanned: readPaths.length,
        truncated: truncated || readPaths.length < allPaths.length,
      },
      shownPaths: [...shown],
      readPaths,
      unreadPaths: allPaths.filter((p) => !read.has(p)),
      parsed: true,
    };
  };
  const fits = (parts: string[]) => parts.join("\n\n").length <= maxBytes;

  // 1. Everything with full context.
  let rendered = blocks.map((b) => b.full);
  if (fits(rendered)) return finish(rendered, blocks, false);

  // 2. Low-risk files lose their context lines.
  rendered = blocks.map((b) => (b.lowRisk ? b.compact : b.full));
  if (fits(rendered)) return finish(rendered, blocks, true);

  // 3. Drop low-risk files entirely.
  const codeBlocks = blocks.filter((b) => !b.lowRisk);
  rendered = codeBlocks.map((b) => b.full);
  if (codeBlocks.length && fits(rendered)) return finish(rendered, codeBlocks, true);

  // 4. All remaining files lose context lines.
  rendered = codeBlocks.map((b) => b.compact);
  if (codeBlocks.length && fits(rendered)) return finish(rendered, codeBlocks, true);

  // 5. Include every compact file that still fits, so one huge file cannot crowd out the rest.
  const candidates = codeBlocks.length ? codeBlocks : blocks;
  const included: FileBlock[] = [];
  let used = 0;
  for (const block of candidates) {
    const cost = block.compact.length + 2; // + separator
    if (used + cost > maxBytes) continue;
    included.push(block);
    used += cost;
  }
  if (included.length) return finish(included.map((b) => b.compact), included, true);

  // Nothing fits whole: show the start of the first file rather than nothing.
  const first = candidates[0];
  return finish([first.compact.slice(0, maxBytes)], [first], true, [first.path]);
}

function withDroppedNote(rendered: string[], droppedPaths: string[]): string {
  if (!droppedPaths.length) return rendered.join("\n\n");
  const shown = droppedPaths.slice(0, 30);
  const more = droppedPaths.length - shown.length;
  return (
    rendered.join("\n\n") +
    `\n\n[NOT SCANNED — diff exceeded size budget: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}]` +
    `\n[Do not report findings for the unscanned files.]`
  );
}

export function extractWithContext(
  diffText: string | null | undefined,
  maxBytes: number = MAX_DIFF_BYTES,
): string {
  return extractScannerInput(diffText, maxBytes).text;
}

/** Paths the scanner sees. [] means "could not determine": callers must fail open. */
export function extractScannablePaths(
  diffText: string | null | undefined,
): string[] {
  if (!diffText) return [];

  const paths: string[] = [];
  try {
    const files = parseDiff(diffText);
    for (const file of files) {
      if (isScannable(file)) paths.push(pathOf(file));
    }
  } catch {
    return [];
  }

  return [...new Set(paths)];
}

/** Deletion-only changes count as scannable; fails open when parsing fails or no files are listed. */
export function hasScannableContent(diffText: string | null | undefined): boolean {
  if (!diffText) return false;

  try {
    const files = parseDiff(diffText);
    let sawAnyFile = false;
    for (const file of files) {
      sawAnyFile = true;
      if (isScannable(file)) return true;
    }
    return !sawAnyFile;
  } catch {
    return true;
  }
}
