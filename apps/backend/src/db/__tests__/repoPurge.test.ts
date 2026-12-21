// The purge must only ever select and delete repos whose purge_after has passed.

type Op = {op: string; args: unknown[]};
type Call = {table: string; ops: Op[]};

const calls: Call[] = [];

function builder(table: string): unknown {
  const record: Call = {table, ops: []};
  calls.push(record);
  const chain: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (v: unknown) => unknown) => resolve({data: [{id: "repo-a"}], error: null});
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

jest.mock("../client", () => ({
  supabase: {from: (table: string) => builder(table)},
}));

import {getExpiredRepos, deleteExpiredRepo} from "../queries";

function argsOf(call: Call, op: string): unknown[] | undefined {
  return call.ops.find((o) => o.op === op)?.args;
}

beforeEach(() => {
  calls.length = 0;
});

it("getExpiredRepos selects only repos past purge_after", async () => {
  const before = Date.now();
  await getExpiredRepos(20);

  const [lt, cutoff] = argsOf(calls[0], "lt") as [string, string];
  expect(lt).toBe("purge_after");
  expect(Date.parse(cutoff)).toBeGreaterThanOrEqual(before);
  expect(argsOf(calls[0], "limit")).toEqual([20]);
});

it("deleteExpiredRepo re-checks purge_after so a re-linked repo survives", async () => {
  expect(await deleteExpiredRepo("repo-a")).toBe(true);

  const del = calls[0];
  expect(del.ops.map((o) => o.op)).toContain("delete");
  expect(argsOf(del, "eq")).toEqual(["id", "repo-a"]);
  expect((argsOf(del, "lt") as unknown[])[0]).toBe("purge_after");
});
