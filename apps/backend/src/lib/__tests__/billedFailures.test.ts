// A call that is billed and then fails must still report its tokens, or AI spend reads low.
const generate = jest.fn();
jest.mock("../../../../../packages/ai-provider", () => ({
  ...jest.requireActual("../../../../../packages/ai-provider"),
  getProvider: () => ({ name: "test", generate }),
}));

import { analyzeCode, classifyProject, discoverSecurityContext } from "../ai";
import { verifyFindings } from "../verifier";
import { BilledError, tokensSpent } from "../../../../../packages/ai-provider";
import type { Finding } from "../../../../../packages/scanner-contract/types";

const reply = (text: string, tokensIn = 100, tokensOut = 10) => ({
  text, tokensIn, tokensOut, cachedTokens: 0, model: "m",
});
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";

beforeAll(() => {
  process.env.AI_SCAN_MODEL ??= "m";
  process.env.AI_SWEEP_MODEL ??= "m";
  process.env.AI_DISCOVERY_MODEL ??= "m";
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(() => generate.mockReset());

it("carries tokens on an unparseable scan answer", async () => {
  generate.mockResolvedValue(reply("not json"));
  const err = await analyzeCode(DIFF, { repo: "o/r", branch: "main", triggerType: "pull_request", author: "a" }).catch((e) => e);
  expect(err).toBeInstanceOf(BilledError);
  expect(tokensSpent(err)).toEqual({ tokensIn: 100, tokensOut: 10 });
});

it("keeps classifier tokens when the provider bills a refused call", async () => {
  generate.mockRejectedValue(new BilledError("declined", 70, 3, "m"));
  expect(await classifyProject(["a.ts"], "o/r")).toMatchObject({ tokensIn: 70, tokensOut: 3 });
});

it("keeps the successful discovery call's tokens when the other fails", async () => {
  generate.mockResolvedValueOnce(reply("{}")).mockRejectedValueOnce(new Error("503"));
  const files = [{ path: "auth.ts", content: "x" }, { path: ".gitsentry/context.md", content: "y" }];
  expect(await discoverSecurityContext(files, "o/r")).toMatchObject({ context: "", tokensIn: 100, tokensOut: 10 });
});

it("keeps verifier tokens when its verdicts can't be parsed", async () => {
  const issue = { category: "xss", file_path: "src/a.ts" } as unknown as Finding;
  generate.mockResolvedValue(reply("garbage"));
  const r = await verifyFindings({ name: "t", generate }, "m", [issue], "in", "o/r");
  expect(r).toMatchObject({ issues: [issue], tokensIn: 100, tokensOut: 10 });
});

it("reports nothing for an error that was never billed", () => {
  expect(tokensSpent(new Error("402"))).toEqual({ tokensIn: 0, tokensOut: 0 });
});
