import type {Finding} from "../../../../packages/scanner-contract/types";

export type BlockLevel = "any" | "high";

export interface RepoScanSettings {
  /** Which findings fail the PR check. "high" means critical and high only. */
  blockOn: BlockLevel;
  /** Files matching these are checked for leaked secrets only. */
  ignoredPaths: string[];
  /** PRs into these branches are not scanned. */
  skipTargetBranches: string[];
  /** PRs with any of these labels are not scanned. */
  skipLabels: string[];
}

export const DEFAULT_SCAN_SETTINGS: RepoScanSettings = {
  blockOn: "any",
  ignoredPaths: [],
  skipTargetBranches: [],
  skipLabels: [],
};

const MAX_ENTRIES = 50;
const MAX_ENTRY_LENGTH = 200;

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v && v.length <= MAX_ENTRY_LENGTH);
  return [...new Set(entries)].slice(0, MAX_ENTRIES);
}

/** Anything missing or malformed falls back to scanning everything and blocking on any issue. */
export function parseScanSettings(raw: unknown): RepoScanSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_SCAN_SETTINGS;
  const value = raw as Record<string, unknown>;
  return {
    blockOn: value.blockOn === "high" ? "high" : "any",
    // "*" and "**" would switch scanning off for the whole repo.
    ignoredPaths: cleanList(value.ignoredPaths).filter((p) => /[^*/.]/.test(p) && !p.startsWith("!")),
    skipTargetBranches: cleanList(value.skipTargetBranches),
    skipLabels: cleanList(value.skipLabels),
  };
}

/** Greedy wildcard match. No regex, so a hostile pattern cannot make it slow. */
function matchWildcard<T>(
  pattern: T[],
  value: T[],
  isStar: (p: T) => boolean,
  same: (p: T, v: T) => boolean,
): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let resume = 0;
  while (v < value.length) {
    if (p < pattern.length && isStar(pattern[p])) {
      star = p++;
      resume = v;
    } else if (p < pattern.length && same(pattern[p], value[v])) {
      p++;
      v++;
    } else if (star >= 0) {
      p = star + 1;
      v = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && isStar(pattern[p])) p++;
  return p === pattern.length;
}

function matchText(pattern: string, value: string): boolean {
  return matchWildcard([...pattern], [...value], (c) => c === "*", (a, b) => a === b);
}

/** `docs`, `docs/` and `*.md` match at any depth, `/docs` or `web/docs` from the root; a folder covers its contents. */
export function matchesPath(pattern: string, path: string): boolean {
  const trimmed = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  const anchored = trimmed.includes("/");
  const segments = trimmed.split("/").filter(Boolean);
  if (!segments.length) return false;
  return matchWildcard(
    [...(anchored ? [] : ["**"]), ...segments, "**"],
    path.split("/"),
    (s) => s === "**",
    matchText,
  );
}

export function isIgnoredPath(settings: RepoScanSettings, path: string): boolean {
  return settings.ignoredPaths.some((pattern) => matchesPath(pattern, path));
}

/** Issues in files the team has since ignored no longer count, except leaked secrets. */
export function withoutIgnored(settings: RepoScanSettings, findings: Finding[]): Finding[] {
  if (!settings.ignoredPaths.length) return findings;
  return findings.filter(
    (f) => f.category === "hardcoded_secret" || !isIgnoredPath(settings, f.file_path),
  );
}

export function matchesSkipLabel(settings: RepoScanSettings, label: string): boolean {
  return settings.skipLabels.some((l) => l.toLowerCase() === label.toLowerCase());
}

/** Why this PR should not be scanned under the repo's own rules, or null to scan it. */
export function skipRuleFor(
  settings: RepoScanSettings,
  pr: {targetBranch: string; labels: string[]},
): "skipped_branch" | "skipped_label" | null {
  if (settings.skipTargetBranches.some((b) => matchText(b, pr.targetBranch))) return "skipped_branch";
  if (pr.labels.some((l) => matchesSkipLabel(settings, l))) return "skipped_label";
  return null;
}

export function blocksMerge(blockOn: BlockLevel, finding: {severity: string}): boolean {
  return blockOn === "any" || finding.severity === "critical" || finding.severity === "high";
}
