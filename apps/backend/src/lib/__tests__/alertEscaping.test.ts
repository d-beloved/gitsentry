jest.mock("../../db/client", () => {
  const alertConfig = {slack_webhook: "https://hooks.slack.com/services/x", email: "owner@example.test", min_severity: "low"};
  const query = {select: () => query, eq: () => query, single: async () => ({data: alertConfig})};
  return {supabase: {from: () => query}};
});

import {notifyIfNeeded, notifyScanFailure} from "../notifier";
import type {Finding} from "../../../../../packages/scanner-contract/types";

const LINK = `<a href="https://evil.example.test">Sign in</a>`;
const LINK_AS_TEXT = "&lt;a href=&quot;https://evil.example.test&quot;&gt;Sign in&lt;/a&gt;";
const fetchMock = jest.fn();
const realFetch = global.fetch;
const realKey = process.env.RESEND_API_KEY;

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ok: true});
  global.fetch = fetchMock as unknown as typeof fetch;
  process.env.RESEND_API_KEY = "test-key";
});
afterAll(() => {
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = realKey;
});

function sentTo(host: string) {
  const call = fetchMock.mock.calls.find(([url]) => new URL(url).host === host);
  if (!call) throw new Error(`Nothing was sent to ${host}`);
  return JSON.parse(call[1].body);
}

const finding = (over: Partial<Finding>) =>
  ({severity: "high", category: "xss", file_path: "a.ts", line_number: 1, description: "d", ...over}) as Finding;

const alert = (repo: string, branch: string, over: Partial<Finding>) =>
  notifyIfNeeded("repo-1", repo, [finding(over)], "pull_request", branch);

describe("emails", () => {
  it.each([
    ["repo name", () => alert(LINK, "b", {})],
    ["branch", () => alert("acme/shop", LINK, {})],
    ["file path", () => alert("acme/shop", "b", {file_path: LINK})],
    ["description", () => alert("acme/shop", "b", {description: LINK})],
    ["repo name in a failed scan", () => notifyScanFailure("repo-1", LINK, "ai_error", true)],
  ])("shows markup in the %s as text", async (_name, send) => {
    await send();
    const {html} = sentTo("api.resend.com");
    expect(html).toContain(LINK_AS_TEXT);
    expect(html).not.toContain(LINK);
  });

  it("keeps the subject as plain text", async () => {
    await alert("acme/a&b", "b", {});
    expect(sentTo("api.resend.com").subject).toContain("acme/a&b");
  });
});

describe("Slack", () => {
  const PING = "<!channel> <https://evil.example.test|Sign in>";

  it.each([
    ["repo name", () => alert(PING, "b", {})],
    ["branch", () => alert("acme/shop", PING, {})],
    ["file path", () => alert("acme/shop", "b", {file_path: PING})],
    ["category", () => alert("acme/shop", "b", {category: PING as Finding["category"]})],
    ["description", () => alert("acme/shop", "b", {description: PING})],
    ["suggested fix", () => alert("acme/shop", "b", {fix_suggestion: PING})],
    ["repo name in a failed scan", () => notifyScanFailure("repo-1", PING, "ai_error", true)],
  ])("shows a ping or link in the %s as text", async (_name, send) => {
    await send();
    const body = JSON.stringify(sentTo("hooks.slack.com"));
    expect(body).toContain("&lt;!channel&gt; &lt;https://evil.example.test|Sign in&gt;");
    expect(body).not.toContain("<!channel>");
    expect(body).not.toContain("<https://evil.example.test");
  });

  it("keeps a backtick in a file name from ending the code early", async () => {
    await alert("acme/shop", "b", {file_path: "a`b.ts"});
    expect(JSON.stringify(sentTo("hooks.slack.com"))).toContain("`a'b.ts:1`");
  });
});
