// Usage warnings must always reach an inbox. Runs against a stub that applies the filters.

type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};

function builder(table: string): unknown {
  let rows = [...(tables[table] ?? [])];
  const chain = {
    select: () => chain,
    eq: (col: string, value: unknown) => ((rows = rows.filter((r) => r[col] === value)), chain),
    in: (col: string, values: unknown[]) => ((rows = rows.filter((r) => values.includes(r[col]))), chain),
    not: (col: string) => ((rows = rows.filter((r) => r[col] !== null)), chain),
    order: (col: string) => ((rows = rows.sort((a, b) => String(a[col]).localeCompare(String(b[col])))), chain),
    limit: (n: number) => ((rows = rows.slice(0, n)), chain),
    single: () => Promise.resolve({data: rows[0] ?? null, error: null}),
    then: (resolve: (v: unknown) => unknown) => resolve({data: rows, error: null}),
  };
  return chain;
}

jest.mock("../client", () => ({supabase: {from: (table: string) => builder(table)}}));

import {getQuotaAlertTarget} from "../queries";

const SLACK = "https://hooks.slack.com/services/x";
const org = (slack: string | null, email: string | null): Row => ({
  id: "org-1",
  alert_slack_webhook: slack,
  alert_email: email,
});
const OWNER: Row = {github_id: 1, org_id: "org-1", role: "owner", email: "owner@example.test", created_at: "2026-01-01"};

describe("getQuotaAlertTarget", () => {
  it("adds the owner's inbox when only Slack is set", async () => {
    tables = {orgs: [org(SLACK, null)], users: [OWNER]};
    expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: SLACK, emails: ["owner@example.test"]});
  });

  it("adds the alert email to the owner, alongside Slack", async () => {
    tables = {orgs: [org(SLACK, "alerts@example.test")], users: [OWNER]};
    expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: SLACK, emails: ["alerts@example.test", "owner@example.test"]});
  });

  it("sends once when the alert email is also an owner's", async () => {
    tables = {orgs: [org(null, "Owner@Example.test")], users: [OWNER]};
    expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: null, emails: ["Owner@Example.test"]});
  });

  it("uses the owner's inbox when nothing is set, or the alert email is blank", async () => {
    for (const email of [null, ""]) {
      tables = {orgs: [org(null, email)], users: [OWNER]};
      expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: null, emails: ["owner@example.test"]});
    }
  });

  it("finds every owner of a GitHub organization through its members", async () => {
    const elsewhere = {org_id: "personal", role: "owner"};
    tables = {
      orgs: [org(SLACK, null)],
      org_members: [
        {org_id: "org-1", github_id: 1, role: "member"},
        {org_id: "org-1", github_id: 2, role: "owner"},
        {org_id: "org-1", github_id: 3, role: "owner"},
        {org_id: "org-1", github_id: 4, role: "owner"},
        {org_id: "org-2", github_id: 5, role: "owner"},
      ],
      users: [
        {...elsewhere, github_id: 1, email: "member@example.test", created_at: "2026-01-01"},
        {...elsewhere, github_id: 2, email: null, created_at: "2026-01-02"},
        {...elsewhere, github_id: 4, email: "later@example.test", created_at: "2026-01-04"},
        {...elsewhere, github_id: 3, email: "first@example.test", created_at: "2026-01-03"},
        {...elsewhere, github_id: 5, email: "other@example.test", created_at: "2026-01-01"},
      ],
    };
    expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: SLACK, emails: ["later@example.test", "first@example.test"]});
  });

  it("still sends to Slack when no inbox is known", async () => {
    tables = {orgs: [org(SLACK, null)], users: []};
    expect(await getQuotaAlertTarget("org-1")).toEqual({slackWebhook: SLACK, emails: []});
  });
});
