jest.mock("../../db/queries", () => ({claimQuotaAlert: jest.fn(), getQuotaAlertTarget: jest.fn()}));
jest.mock("../../db/client", () => ({supabase: {}}));

import {warnIfQuotaLow} from "../quotaAlert";
import {quotaAlertText} from "../notifier";
import {claimQuotaAlert, getQuotaAlertTarget} from "../../db/queries";

const SLACK = "https://hooks.slack.com/services/x";
const OWNERS = ["owner@example.test", "second@example.test"];
const fetchMock = jest.fn();
const realFetch = global.fetch;
const realKey = process.env.RESEND_API_KEY;

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockResolvedValue({ok: true});
  global.fetch = fetchMock as unknown as typeof fetch;
  process.env.RESEND_API_KEY = "test-key";
  (claimQuotaAlert as jest.Mock).mockResolvedValue({level: 80, used: 40, total: 50});
  (getQuotaAlertTarget as jest.Mock).mockResolvedValue({slackWebhook: SLACK, emails: OWNERS});
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = realKey;
});

describe("quotaAlertText", () => {
  it("says how many are used and left", () => {
    const {title, detail} = quotaAlertText({level: 80, used: 40, limit: 50, plan: "starter"});
    expect(title).toBe("40 of 50 scans used");
    expect(detail).toContain("80%");
    expect(detail).toContain("10 left");
    expect(detail).toContain("higher plan");
  });

  it("says scanning stops once everything is used, and offers no upgrade on the top plan", () => {
    const {title, detail} = quotaAlertText({level: 100, used: 500, limit: 500, plan: "pro"});
    expect(title).toBe("All 500 scans for this period are used");
    expect(detail).toContain("won't be scanned");
    expect(detail).not.toContain("higher plan");
  });
});

describe("warnIfQuotaLow", () => {
  it("sends to Slack and email when a level is newly reached", async () => {
    await warnIfQuotaLow("org-1", 50, "starter");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([SLACK, "https://api.resend.com/emails/batch"]);
    const subject = "Gitsentry.dev: 40 of 50 scans used";
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject(OWNERS.map((to) => ({to: [to], subject})));
  });

  it("sends nothing when no new level is reached", async () => {
    (claimQuotaAlert as jest.Mock).mockResolvedValue(null);
    await warnIfQuotaLow("org-1", 50, "starter");
    expect(getQuotaAlertTarget).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "http://hooks.slack.com/x",
    "https://hooks.slack.com.example.test/x",
    "https://hooks.slack.com@127.0.0.1/x",
    "https://hooks.slack.com:8443/x",
    "http://127.0.0.1:6379/",
    "not a url",
  ])("never posts to %s, and still emails", async (slackWebhook) => {
    (getQuotaAlertTarget as jest.Mock).mockResolvedValue({slackWebhook, emails: OWNERS});
    await warnIfQuotaLow("org-1", 50, "starter");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["https://api.resend.com/emails/batch"]);
  });

  it("doesn't follow redirects from Slack", async () => {
    await warnIfQuotaLow("org-1", 50, "starter");
    expect(fetchMock.mock.calls[0][1].redirect).toBe("error");
  });

  it("still emails when Slack fails", async () => {
    fetchMock.mockResolvedValueOnce({ok: false, status: 500});
    await warnIfQuotaLow("org-1", 50, "starter");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never throws, so a scan carries on when the warning can't be checked", async () => {
    (claimQuotaAlert as jest.Mock).mockRejectedValue(new Error("function missing"));
    await expect(warnIfQuotaLow("org-1", 50, "starter")).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
