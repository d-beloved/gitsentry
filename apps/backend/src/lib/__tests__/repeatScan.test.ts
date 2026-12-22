jest.mock("../../db/queries", () => ({}));

import type {ScannedChange, ScannedFinding} from "../../db/queries";
import type {Finding} from "../../../../../packages/scanner-contract/types";
import {decideRepeat} from "../repeatScan";

const at = (day: number) => `2026-01-0${day}T00:00:00Z`;
const read = (fingerprint: string, over: Partial<ScannedChange> = {}): ScannedChange => ({
  fingerprint, scan_id: "s1", file_path: "a.ts", created_at: at(1), ...over,
});
const finding = (over: Partial<ScannedFinding> = {}): ScannedFinding => ({
  id: "f1", scan_id: "s1", severity: "high", category: "xss", file_path: "a.ts", line_number: 1,
  code_snippet: null, description: "", fix_suggestion: "", ...over,
});
const decide = (over: Partial<Parameters<typeof decideRepeat>[0]> = {}) =>
  decideRepeat({
    changes: [{path: "a.ts", fingerprint: "h1"}],
    matches: [read("h1")],
    findings: [],
    alsoRead: [read("h1")],
    priorOpen: [],
    ...over,
  });

describe("decideRepeat", () => {
  it("skips when every change was read and nothing is open", () => {
    expect(decide()).toEqual({inherited: []});
  });

  it("scans when anything is new, or nothing can be compared", () => {
    expect(decide({changes: [{path: "a.ts", fingerprint: "h1"}, {path: "a.ts", fingerprint: "h2"}]})).toBeNull();
    expect(decide({changes: []})).toBeNull();
  });

  it("brings an open issue along, linked to where it was first found", () => {
    expect(decide({findings: [finding()]})?.inherited).toMatchObject([{id: "f1", duplicate_of: "f1"}]);
    expect(decide({findings: [finding({duplicate_of: "f0"})]})?.inherited).toMatchObject([{duplicate_of: "f0"}]);
  });

  it("lists an issue once, and not at all when this PR already has it", () => {
    const twice = [finding(), finding({id: "f2", duplicate_of: "f1"})];
    expect(decide({findings: twice})?.inherited).toHaveLength(1);
    expect(decide({findings: twice, priorOpen: [finding() as Finding]})?.inherited).toEqual([]);
  });

  it("scans when a closed issue's code comes back", () => {
    expect(decide({findings: [finding({is_stale: true})]})).toBeNull();
    expect(decide({findings: [finding({is_resolved: true})]})).toBeNull();
  });

  it("trusts a later scan of the same file over an issue closed before it", () => {
    expect(
      decide({
        matches: [read("h1"), read("h1", {scan_id: "s2", created_at: at(2)})],
        findings: [finding({is_stale: true})],
      }),
    ).toEqual({inherited: []});
  });

  it("scans when the open issue may sit in a change this PR doesn't have", () => {
    expect(decide({findings: [finding()], alsoRead: [read("h1"), read("h9")]})).toBeNull();
  });

  it("scans when the push may be the fix for an issue open on this PR", () => {
    const open = finding({id: "mine", scan_id: "s0"}) as Finding;
    expect(decide({priorOpen: [open]})).toBeNull();
    expect(decide({priorOpen: [{...open, file_path: "other.ts"}]})).toEqual({inherited: []});
  });
});
