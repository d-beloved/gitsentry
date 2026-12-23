/** Tells which open issues a partial scan of their file gives no verdict on. */

import parseDiff from "parse-diff";
import type {Finding} from "../../../../packages/scanner-contract/types";
import {isSameIssue, normalizeSnippet} from "./dedupe";
import {pathOf} from "./differ";

type ParsedFile = ReturnType<typeof parseDiff>[number];

interface Line {
  text: string;
  /** Position before the push. */
  ln: number;
  /** Part of the diff, changed or as context. */
  inDiff: boolean;
  removed: boolean;
}

interface OldFile {
  lines: Line[];
  /** False when only the parts in the diff are known. */
  whole: boolean;
}

/** How far off a recorded line number may be and still point at the code. */
const NEARBY = 3;
/** Shorter lines are too common to stand in for a whole snippet. */
const MIN_LONE_LINE = 20;
const MASKED = /…?\[REDACTED\]/;

const line = (text: string, ln: number, inDiff = false, removed = false): Line => ({
  text: normalizeSnippet(text), ln, inDiff, removed,
});

function oldSide(chunk: ParsedFile["chunks"][number]): Line[] {
  const lines: Line[] = [];
  for (const change of chunk.changes) {
    if (change.type === "add" || change.content.startsWith("\\")) continue;
    const removed = change.type === "del";
    lines.push(line(change.content.slice(1), change.type === "del" ? change.ln : change.ln1, true, removed));
  }
  return lines;
}

/** The file as it was before the push: its current text with the diff undone. */
function rebuildOldFile(file: ParsedFile, current: string | null): OldFile {
  const partial = (): OldFile => ({
    // The gap stops a match from running across two separate parts of the file.
    lines: file.chunks.flatMap((c) => [...oldSide(c), {...line("", -1), text: "\n"}]),
    whole: false,
  });
  if (current === null) return partial();

  const now = current.split("\n");
  const lines: Line[] = [];
  let next = 1;
  for (const chunk of file.chunks) {
    // With no lines left on the new side, git names the line before the gap.
    const start = chunk.newLines ? chunk.newStart : chunk.newStart + 1;
    while (next < start) lines.push(line(now[next++ - 1] ?? "", lines.length + 1));
    const old = oldSide(chunk);
    if (old.length && old[0].ln !== lines.length + 1) return partial();
    lines.push(...old);
    next = start + chunk.newLines;
  }
  while (next <= now.length) lines.push(line(now[next++ - 1], lines.length + 1));
  return {lines, whole: true};
}

/** Every place the snippet appears, as the lines it covers. */
function findCode(lines: Line[], snippet: string | null): Line[][] {
  const wanted = (snippet ?? "").split("\n").map(normalizeSnippet).filter(Boolean);
  const longest = [...wanted].sort((a, b) => b.length - a.length)[0] ?? "";
  const filled = lines.filter((l) => l.text);
  const starts: number[] = [];
  let text = "";
  for (const l of filled) {
    starts.push(text.length);
    text += `${l.text} `;
  }

  for (const code of [wanted.join(" "), longest.length >= MIN_LONE_LINE ? longest : ""]) {
    if (!code) continue;
    const parts = code.split(MASKED).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    let first = 0;
    const found = [...text.matchAll(new RegExp(parts.join(".{1,500}?"), "g"))].map((m) => {
      while (starts[first + 1] <= m.index) first++;
      let end = first + 1;
      while (starts[end] < m.index + m[0].length) end++;
      return filled.slice(first, end);
    });
    if (found.length) return found;
  }
  return [];
}

type Verdict = "read" | "unread" | "unknown";

function judge(issue: Finding, old: OldFile, contextShown: boolean): Verdict {
  // Secrets are matched on changed lines only, so one left in place was not checked again.
  const contextCounts = contextShown && issue.category !== "hardcoded_secret";
  const wasRead = (code: Line[]) =>
    code.some((l) => l.removed) || (contextCounts && code.every((l) => l.inDiff));
  const near = (code: Line[]) =>
    issue.line_number != null && code.some((l) => Math.abs(l.ln - issue.line_number!) <= NEARBY);

  const places = findCode(old.lines, issue.code_snippet);
  if (places.length) {
    const here = places.filter(near);
    if (!here.length && !old.whole) return "unknown";
    // An earlier push may have moved the code. If it could be any of several, all must be read.
    return (here.length ? here : places).every(wasRead) ? "read" : "unread";
  }
  const recorded = old.lines.filter((l) => l.ln === issue.line_number);
  return recorded.length && wasRead(recorded) ? "read" : "unknown";
}

/** Of these open issues in files a push changed, those whose code was neither re-read nor removed. */
export async function findUnreadIssues(input: {
  diff: string;
  open: Finding[];
  /** What this scan reported. */
  reported: Finding[];
  /** False when unchanged lines were dropped to make a large diff fit. */
  contextShown: boolean;
  readFile: (path: string) => Promise<string>;
}): Promise<Finding[]> {
  const {diff, open, reported, contextShown, readFile} = input;
  if (!open.length) return [];

  const files = new Map(parseDiff(diff).map((f) => [pathOf(f), f]));
  const oldFiles = new Map<string, OldFile>();
  await Promise.all(
    [...new Set(open.map((f) => f.file_path))].map(async (path) => {
      const file = files.get(path);
      if (!file || file.deleted) return;
      const current = await readFile(path).catch((err: Error) => {
        console.error(`[findings] could not read ${path}:`, err.message);
        return null;
      });
      oldFiles.set(path, rebuildOldFile(file, current));
    }),
  );

  return open.filter((issue) => {
    if (files.get(issue.file_path)?.deleted) return false;
    const old = oldFiles.get(issue.file_path);
    const verdict = old ? judge(issue, old, contextShown) : "unknown";
    if (verdict === "read") return false;
    return verdict === "unread" || !reported.some((r) => isSameIssue(r, issue));
  });
}
