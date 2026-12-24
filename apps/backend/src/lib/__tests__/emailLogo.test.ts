jest.mock("../../db/client", () => {
  const alertConfig = {slack_webhook: null, email: "owner@example.test", min_severity: "low"};
  const query = {select: () => query, eq: () => query, single: async () => ({data: alertConfig})};
  return {supabase: {from: () => query}};
});

import type {Finding} from "../../../../../packages/scanner-contract/types";

const SITE = "https://site.example.test";
const fetchMock = jest.fn();
const realFetch = global.fetch;
const realEnv = {...process.env};
let notifier: typeof import("../notifier");

beforeAll(async () => {
  Object.assign(process.env, {PRODUCT_URL: SITE, RESEND_API_KEY: "test-key", FROM_EMAIL: "alerts@example.test"});
  global.fetch = fetchMock.mockResolvedValue({ok: true}) as unknown as typeof fetch;
  // PRODUCT_URL is read when the module loads.
  notifier = await import("../notifier");
});
beforeEach(() => fetchMock.mockClear());
afterAll(() => {
  global.fetch = realFetch;
  process.env = realEnv;
});

function sentHtml(): string {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  return (Array.isArray(body) ? body[0] : body).html;
}

const finding = {
  severity: "high",
  file_path: "src/db.ts",
  line_number: 12,
  description: "User input reaches the query unchecked.",
} as Finding;

it.each([
  ["security alert", () => notifier.notifyIfNeeded("repo-1", "acme/storefront", [finding], "push_main", "main", "scan-0001")],
  ["failed scan", () => notifier.notifyScanFailure("repo-1", "acme/storefront", "ai_error", true, "scan-0001")],
  ["scan limit", () => notifier.sendQuotaAlert({slackWebhook: null, emails: ["owner@example.test"]}, {level: 80, used: 40, limit: 50, plan: "starter"})],
])("the %s email carries the logo, linked to the site", async (_name, send) => {
  await send();
  const html = sentHtml();
  expect(html).toContain(`<a href="${SITE}"`);
  expect(html).toContain(`src="${SITE}/email-logo.png"`);
});
