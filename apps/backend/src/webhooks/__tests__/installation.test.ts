// Uninstall must soft-delete (30-day grace), and a re-install must re-link repos by github_id.
// Runs the real queries against a recording query-builder stub.

type Op = {op: string; args: unknown[]};
type Call = {table: string; ops: Op[]};

const calls: Call[] = [];
let existingRepos: {github_id: number; removed_at: string | null}[] = [];

function resultFor(record: Call): unknown {
  const ops = record.ops.map((o) => o.op);
  if (record.table === "orgs") return {data: {id: "org-new"}, error: null};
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

import {handleInstallation} from "../installation";

const DAY = 86_400_000;

function argsOf(call: Call, op: string): unknown[] | undefined {
  return call.ops.find((o) => o.op === op)?.args;
}

function find(table: string, op: string): Call[] {
  return calls.filter((c) => c.table === table && c.ops.some((o) => o.op === op));
}

function payload(action: string, repositories: unknown[] = []): Record<string, unknown> {
  return {
    action,
    installation: {id: 77, account: {id: 900, login: "acme-org", type: "Organization"}},
    sender: {id: 5},
    repositories,
  };
}

beforeEach(() => {
  calls.length = 0;
  existingRepos = [];
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("installation deleted", () => {
  it("soft-deletes the installation's repos with a 30-day purge_after", async () => {
    const before = Date.now();
    await handleInstallation(payload("deleted"));

    const [update] = find("repos", "update");
    const fields = argsOf(update, "update")![0] as Record<string, unknown>;
    expect(fields.is_active).toBe(false);
    expect(Date.parse(fields.removed_at as string)).toBeGreaterThanOrEqual(before);
    const graceMs = Date.parse(fields.purge_after as string) - Date.parse(fields.removed_at as string);
    expect(graceMs).toBe(30 * DAY);

    expect(argsOf(update, "eq")).toEqual(["installation_id", 77]);
    // Repos removed earlier keep their original deadline.
    expect(argsOf(update, "is")).toEqual(["removed_at", null]);
  });

  it("deletes only the installation row: no repo deletes, no archiving", async () => {
    await handleInstallation(payload("deleted"));

    expect(find("repos", "delete")).toHaveLength(0);
    expect(calls.filter((c) => c.table === "findings")).toHaveLength(0);
    expect(calls.filter((c) => c.table === "training_corpus")).toHaveLength(0);

    const [del] = find("installations", "delete");
    expect(argsOf(del, "eq")).toEqual(["github_install_id", 77]);
  });
});

describe("installation created", () => {
  it("re-links a repo kept in the grace period and clears removed_at/purge_after", async () => {
    existingRepos = [{github_id: 111, removed_at: "2026-12-01T00:00:00.000Z"}];

    await handleInstallation(
      payload("created", [
        {id: 111, full_name: "acme-org/api", private: true},
        {id: 222, full_name: "acme-org/web", private: false},
      ]),
    );

    const [relink] = find("repos", "update");
    expect(argsOf(relink, "update")![0]).toEqual({
      org_id: "org-new",
      installation_id: 77,
      full_name: "acme-org/api",
      is_private: true,
      removed_at: null,
      purge_after: null,
      is_active: true,
    });
    expect(argsOf(relink, "eq")).toEqual(["github_id", 111]);

    const [insert] = find("repos", "upsert");
    expect(argsOf(insert, "upsert")![0]).toEqual([
      {
        github_id: 222,
        full_name: "acme-org/web",
        org_id: "org-new",
        installation_id: 77,
        is_private: false,
        is_active: false,
      },
    ]);
  });

  it("keeps is_active of a known repo that was never removed", async () => {
    existingRepos = [{github_id: 111, removed_at: null}];

    await handleInstallation(payload("created", [{id: 111, full_name: "acme-org/api"}]));

    const [relink] = find("repos", "update");
    const fields = argsOf(relink, "update")![0] as Record<string, unknown>;
    expect(fields).not.toHaveProperty("is_active");
    expect(fields.purge_after).toBeNull();
    expect(find("repos", "upsert")).toHaveLength(0);
  });
});
