/** Tells a PR's own changes from what a merge of its base branch brought in. */

interface Line {
  sign: string;
  text: string;
  /** Position in each version. For a line that version lacks, where it would be. */
  oldLn: number;
  newLn: number;
  noNewline: boolean;
}

interface Hunk {
  oldStart: number;
  newStart: number;
  newCount: number;
  oldCount: number;
  heading: string;
  lines: Line[];
}

interface Section {
  text: string;
  from: string;
  path: string;
}

interface FileChanges {
  text: string;
  added: Set<number>;
  removed: Array<{text: string; oldLn: number; newLn: number}>;
  /** How often each changed line appears, by sign and text. */
  counts: Map<string, number>;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

const unquote = (name: string) => name.replace(/\t$/, "").replace(/^"(.*)"$/, "$1");
const isBlank = (line: Line) => !line.text.trim();

function readSection(text: string): Section {
  const header = text.split(/^@@ /m, 1)[0].split("\n");
  const after = (prefix: string) => {
    const line = header.find((l) => l.startsWith(prefix));
    return line === undefined ? undefined : unquote(line.slice(prefix.length));
  };
  const side = (prefix: string) => {
    const name = after(prefix);
    return name === "/dev/null" ? undefined : name?.replace(/^[ab]\//, "");
  };

  let from = side("--- ") ?? after("rename from ");
  let to = side("+++ ") ?? after("rename to ");
  if (!from && !to) {
    // No line changes and no rename, so both halves name the same file.
    const names = header[0].slice("diff --git ".length);
    from = to = unquote(names.slice((names.length + 1) / 2)).replace(/^b\//, "");
  }
  const path = to ?? from;
  if (!path) throw new Error("A file in the diff has no path");
  return {text: text.endsWith("\n") ? text : `${text}\n`, from: from ?? path, path};
}

function readSections(diff: string): Section[] {
  const parts = diff.split(/^(?=diff --git )/m).filter((part) => part.trim());
  if (parts.some((part) => !part.startsWith("diff --git "))) throw new Error("Not a git diff");
  return parts.map(readSection);
}

function readHunks(section: Section): Hunk[] {
  const lines = section.text.split("\n");
  const hunks: Hunk[] = [];
  let i = lines.findIndex((l) => HUNK.test(l));
  if (i < 0) return hunks;

  while (i < lines.length - 1) {
    const match = lines[i++].match(HUNK);
    if (!match) throw new Error(`Unexpected line in the diff of ${section.path}`);
    const hunk: Hunk = {
      oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1),
      newStart: Number(match[3]), newCount: Number(match[4] ?? 1),
      heading: match[5], lines: [],
    };
    let {oldStart: oldLn, newStart: newLn} = hunk;
    let oldLeft = hunk.oldCount;
    let newLeft = hunk.newCount;
    while (oldLeft > 0 || newLeft > 0 || lines[i]?.startsWith("\\")) {
      const raw = lines[i++];
      const sign = raw?.[0];
      if (sign === "\\") {
        hunk.lines[hunk.lines.length - 1].noNewline = true;
        continue;
      }
      if (sign !== "+" && sign !== "-" && sign !== " ") {
        throw new Error(`Unexpected line in the diff of ${section.path}`);
      }
      hunk.lines.push({sign, text: raw.slice(1), oldLn, newLn, noNewline: false});
      if (sign !== "+") { oldLn++; oldLeft--; }
      if (sign !== "-") { newLn++; newLeft--; }
    }
    hunks.push(hunk);
  }
  return hunks;
}

function indexByPath(diff: string): Map<string, FileChanges> {
  const files = new Map<string, FileChanges>();
  for (const section of readSections(diff)) {
    // A file that changes type is listed twice.
    const file: FileChanges = files.get(section.path) ?? {
      text: "", added: new Set(), removed: [], counts: new Map(),
    };
    files.set(section.path, file);
    file.text += section.text;
    for (const line of readHunks(section).flatMap((h) => h.lines)) {
      if (line.sign === " ") continue;
      if (line.sign === "+") file.added.add(line.newLn);
      else file.removed.push(line);
      if (!isBlank(line)) count(file.counts, line);
    }
  }
  return files;
}

function count(counts: Map<string, number>, line: Line): void {
  const key = line.sign + line.text;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** The hunk with only the PR's changes marked, or null if it has none. */
function keepOwnLines(hunk: Hunk, before?: FileChanges, now?: FileChanges): Hunk | null {
  const near = (at: number, start: number, length: number) => at >= start - 1 && at <= start + length + 1;
  const removedNow = new Set(
    now?.removed.filter((r) => near(r.newLn, hunk.newStart, hunk.newCount)).map((r) => r.text),
  );
  const removedBefore = new Set(
    before?.removed.filter((r) => near(r.newLn, hunk.oldStart, hunk.oldCount)).map((r) => r.text),
  );
  const isOwn = (line: Line) =>
    line.sign === "+"
      // Added by the PR, or put back after the PR had removed it.
      ? now?.added.has(line.newLn) || removedBefore.has(line.text)
      // The PR's own earlier line, or a base line the PR now removes.
      : before?.added.has(line.oldLn) || removedNow.has(line.text);

  let hasOwn = false;
  const lines: Line[] = [];
  for (const line of hunk.lines) {
    if (line.sign === " " || isOwn(line)) {
      lines.push(line);
      if (line.sign !== " " && !isBlank(line)) hasOwn = true;
    } else if (line.sign === "+") {
      lines.push({...line, sign: " "});
    }
  }
  return hasOwn ? {...hunk, lines} : null;
}

function render(section: Section, hunks: Hunk[]): string {
  const header = section.text.split(/^(?=@@ )/m, 1)[0];
  const range = (start: number, length: number) => (length === 1 ? `${start}` : `${start},${length}`);
  const body = hunks.map((h) => {
    const oldCount = h.lines.filter((l) => l.sign !== "+").length;
    const newCount = h.lines.filter((l) => l.sign !== "-").length;
    const lines = h.lines.map((l) => `${l.sign}${l.text}\n${l.noNewline ? "\\ No newline at end of file\n" : ""}`);
    return `@@ -${range(h.oldStart, oldCount)} +${range(h.newStart, newCount)} @@${h.heading}\n${lines.join("")}`;
  });
  return header + body.join("");
}

/**
 * The part of `sinceLast` that is the PR's own, judged by its diff against its base at the last
 * scan (`before`) and now (`now`). Throws on a diff it can't read.
 */
export function keepOwnChanges(sinceLast: string, before: string, now: string): string {
  const prBefore = indexByPath(before);
  const prNow = indexByPath(now);
  const kept = new Map<string, string>();
  const shown = new Map<string, Map<string, number>>();
  const oldPaths = new Map<string, string>();

  for (const section of readSections(sinceLast)) {
    const was = prBefore.get(section.from);
    const is = prNow.get(section.path);
    oldPaths.set(section.path, section.from);
    if (!was && !is) continue;

    const hunks = readHunks(section);
    const own = hunks.map((h) => keepOwnLines(h, was, is)).filter((h) => h !== null);
    // Binary files and plain renames have no lines to judge.
    const text = own.length ? render(section, own) : !hunks.length && is ? section.text : "";
    if (text) kept.set(section.path, (kept.get(section.path) ?? "") + text);

    const counts = shown.get(section.path) ?? new Map<string, number>();
    shown.set(section.path, counts);
    for (const line of own.flatMap((h) => h.lines)) if (line.sign !== " ") count(counts, line);
  }

  // A merge can also change the PR by discarding the base's work. That shows only in the PR's own
  // diff, so a file with a new line not covered above is scanned as the PR now has it.
  for (const [path, file] of prNow) {
    const earlier = prBefore.get(oldPaths.get(path) ?? path)?.counts;
    const missed = [...file.counts].some(
      ([line, n]) => n - (earlier?.get(line) ?? 0) > (shown.get(path)?.get(line) ?? 0),
    );
    if (missed) kept.set(path, file.text);
  }
  return [...kept.values()].join("");
}
