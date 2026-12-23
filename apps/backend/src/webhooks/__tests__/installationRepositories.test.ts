// Adding a repo back re-links it by github_id; removing one starts its 30-day grace period.
// Runs the real queries against a recording query-builder stub.

type Op = {op: string; args: unknown[]};
type Call = {table: string; ops: Op[]};

const calls: Call[] = [];
let existingRepos: {github_id: number; removed_at: string | null}[] = [];
let orgPlan = "free";

function resultFor(record: Call): unknown {
  const ops = record.ops.map((o) => o.op);
  if (record.table === "installations") {
    return {data: {org_id: "org-1", orgs: {id: "org-1", plan: orgPlan}}, error: null};
  }
  if (record.table === "repos" && ops.includes("select") && !ops.includes("update")) {
    return {data: existingRepos, error: null};
  }
  return {data: null, error: null};
}

function builder(table: string): unknown {
  const record: Call = {table, ops: []};
  calls.push(record);
  const chain: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (v: unknown) => unknown) => resolve(resultFor(record));
        }
        return (...args: unknown[]) => {
          record.ops.push({op: String(prop), args});
          return chain;
        };
      },
    },
  );
  return chain;
}

jest.mock("../../db/client", () => ({
  supabase: {from: (table: string) => builder(table)},
}));
jest.mock("../../lib/branchProtection", () => ({
  ...jest.requireActual("../../lib/branchProtection"),
  protectRepo: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/github", () => ({
  removeBranchProtection: jest.fn().mockResolvedValue(undefined),
}));

import {handleInstallationRepositories} from "../installationRepositories";
import {protectRepo} from "../../lib/branchProtection";
import {removeBranchProtection} from "../../lib/github";

const DAY = 86_400_000;

function argsOf(call: Call, op: string): unknown[] | undefined {
  return call.ops.find((o) => o.op === op)?.args;
}

function find(table: string, op: string): Call[] {
  return calls.filter((c) => c.table === table && c.ops.some((o) => o.op === op));
}

beforeEach(() => {
  calls.length = 0;
  existingRepos = [];
  orgPlan = "free";
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("installation_repositories added", () => {
  it("re-links a removed repo and clears removed_at/purge_after", async () => {
    existingRepos = [{github_id: 111, removed_at: "2026-12-10T00:00:00.000Z"}];

    await handleInstallationRepositories({
      action: "added",
      installation: {id: 77},
      repositories_added: [{id: 111, full_name: "acme-org/api", private: false}],
    });

    const [relink] = find("repos", "update");
    expect(argsOf(relink, "update")![0]).toEqual({
      org_id: "org-1",
      installation_id: 77,
      full_name: "acme-org/api",
      is_private: false,
      removed_at: null,
      purge_after: null,
      is_active: true,
    });
    expect(argsOf(relink, "eq")).toEqual(["github_id", 111]);
    expect(find("repos", "upsert")).toHaveLength(0);
  });

  it("still sets up branch protection for pro orgs", async () => {
    orgPlan = "pro";

    await handleInstallationRepositories({
      action: "added",
      installation: {id: 77},
      repositories_added: [{id: 333, full_name: "acme-org/new"}],
    });

    expect(find("repos", "upsert")).toHaveLength(1);
    expect(protectRepo).toHaveBeenCalledWith("acme-org/new", 77);
  });

  it("removes the check from every branch we protected when a repo is removed", async () => {
    orgPlan = "pro";
    existingRepos = [{
      full_name: "acme-org/api", default_branch: "trunk", protected_branches: {dev: true, staging: null, prod: "off"},
    }] as never;

    await handleInstallationRepositories({
      action: "removed",
      installation: {id: 77},
      repositories_removed: [{id: 111, full_name: "acme-org/api"}],
    });

    expect((removeBranchProtection as jest.Mock).mock.calls.map(([, branch]) => branch)).toEqual(["trunk", "dev", "staging"]);
  });
});

describe("installation_repositories removed", () => {
  it("sets purge_after 30 days out, scoped to this installation", async () => {
    await handleInstallationRepositories({
      action: "removed",
      installation: {id: 77},
      repositories_removed: [{id: 111}],
    });

    const [update] = find("repos", "update");
    const fields = argsOf(update, "update")![0] as Record<string, unknown>;
    expect(fields.is_active).toBe(false);
    expect(Date.parse(fields.purge_after as string) - Date.parse(fields.removed_at as string)).toBe(
      30 * DAY,
    );
    expect(argsOf(update, "in")).toEqual(["github_id", [111]]);
    // A repo already re-linked to another installation must not be touched.
    expect(argsOf(update, "eq")).toEqual(["installation_id", 77]);
    expect(argsOf(update, "is")).toEqual(["removed_at", null]);
    expect(find("repos", "delete")).toHaveLength(0);
  });
});
