import type {Finding} from "../../../../packages/scanner-contract/types";
import {
  findScannedChanges,
  getFindingsInFiles,
  getScannedChangesByScan,
  type ScannedChange,
  type ScannedFinding,
} from "../db/queries";
import {fingerprintChanges, type ChangeFingerprint} from "./differ";

/** Beyond this a lookup costs more than it is worth; the PR is just scanned. */
const MAX_FINGERPRINTS = 1000;

export interface RepeatDecision {
  /** Open issues found when these changes were first read, not yet recorded on this PR. */
  inherited: Finding[];
}

const fileKey = (scanId: string, path: string) => `${scanId}\n${path}`;
const canonicalId = (f: Finding) => f.duplicate_of ?? f.id;

/** Null means "scan it". Any doubt about what an earlier verdict covers resolves to a scan. */
export function decideRepeat(input: {
  changes: ChangeFingerprint[];
  /** Earlier readings of these changes. */
  matches: ScannedChange[];
  /** Findings from those scans in those files, false positives excluded. */
  findings: ScannedFinding[];
  /** Everything the scans with open findings read in those files. */
  alsoRead: ScannedChange[];
  /** What is already open on this PR. */
  priorOpen: Finding[];
}): RepeatDecision | null {
  const {changes, matches, findings, alsoRead, priorOpen} = input;
  const present = new Set(changes.map((c) => c.fingerprint));
  const matched = new Set(matches.map((m) => m.fingerprint));
  if (!changes.length || changes.some((c) => !matched.has(c.fingerprint))) return null;

  const matchedFiles = new Set(matches.map((m) => fileKey(m.scan_id, m.file_path)));
  const readAt = new Map(matches.map((m) => [m.scan_id, m.created_at]));
  const relevant = findings.filter((f) => matchedFiles.has(fileKey(f.scan_id, f.file_path)));

  // A closed issue whose code is back (a reverted fix) needs a fresh look, unless a later scan
  // read this file and has already given one.
  const closed = relevant.filter((f) => f.is_stale || f.is_resolved);
  for (const f of closed) {
    const foundAt = Date.parse(readAt.get(f.scan_id)!);
    const readLater = matches.some(
      (m) => m.file_path === f.file_path && Date.parse(m.created_at) > foundAt,
    );
    if (!readLater) return null;
  }

  // An open issue may belong to a part of the file this PR doesn't carry; only a scan can tell.
  const open = relevant.filter((f) => !f.is_stale && !f.is_resolved);
  const openFiles = new Set(open.map((f) => fileKey(f.scan_id, f.file_path)));
  if (
    alsoRead.some((r) => openFiles.has(fileKey(r.scan_id, r.file_path)) && !present.has(r.fingerprint))
  ) {
    return null;
  }

  // These changes touch a file with an open issue here and may be the fix; only a scan can clear it.
  const confirmed = new Set(open.map(canonicalId));
  const touched = new Set(changes.map((c) => c.path));
  if (priorOpen.some((f) => touched.has(f.file_path) && !confirmed.has(canonicalId(f)))) return null;

  const listed = new Set(priorOpen.map(canonicalId));
  const inherited: Finding[] = [];
  for (const f of open) {
    const id = canonicalId(f);
    if (listed.has(id)) continue;
    listed.add(id);
    inherited.push({...f, duplicate_of: id});
  }
  return {inherited};
}

/** Whether completed scans of this repo have already read every change in the diff. */
export async function findRepeat(
  repoId: string,
  diff: string,
  priorOpen: Finding[],
): Promise<RepeatDecision | null> {
  const changes = fingerprintChanges(diff);
  if (!changes.length || changes.length > MAX_FINGERPRINTS) return null;

  const matches = await findScannedChanges(repoId, changes.map((c) => c.fingerprint));
  if (!matches) return null;

  const paths = [...new Set(matches.map((m) => m.file_path))];
  const findings = await getFindingsInFiles([...new Set(matches.map((m) => m.scan_id))], paths);
  const openScans = [
    ...new Set(findings.filter((f) => !f.is_stale && !f.is_resolved).map((f) => f.scan_id)),
  ];
  const alsoRead = await getScannedChangesByScan(openScans, paths);
  return decideRepeat({changes, matches, findings, alsoRead, priorOpen});
}
