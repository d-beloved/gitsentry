import {scanLimitFor, scansLeftAfterClaim} from "../scanLimit";

const NOW = new Date("2026-08-15T12:00:00Z");
const PAID = {
  plan: "pro" as const, scan_month: "2026-07", paddle_subscription_id: "sub_1",
  bonus_scans: 40, bonus_scans_month: "2026-07", monthly_scan_limit: null as number | null,
};
const COMPED = {...PAID, paddle_subscription_id: null, scan_month: "2026-08", bonus_scans_month: "2026-08"};

describe("scanLimitFor", () => {
  it("adds given scans to the plan limit", () => {
    expect(scanLimitFor(PAID, NOW)).toBe(540);
    expect(scanLimitFor(COMPED, NOW)).toBe(540);
    expect(scanLimitFor({...COMPED, plan: "free"}, NOW)).toBe(50);
  });

  it("drops given scans once the billing month resets", () => {
    expect(scanLimitFor({...PAID, scan_month: "2026-08"}, NOW)).toBe(500);
    expect(scanLimitFor({...COMPED, scan_month: "2026-07", bonus_scans_month: "2026-07"}, NOW)).toBe(500);
  });

  it("counts scans given before the first scan of the month", () => {
    expect(scanLimitFor({...COMPED, scan_month: "2026-07"}, NOW)).toBe(540);
    expect(scanLimitFor({...COMPED, scan_month: null}, NOW)).toBe(540);
  });

  it("falls back to the plan limit", () => {
    expect(scanLimitFor(null, NOW)).toBe(10);
    expect(scanLimitFor({...PAID, bonus_scans: null, bonus_scans_month: null}, NOW)).toBe(500);
    expect(scanLimitFor({...PAID, bonus_scans: -5}, NOW)).toBe(500);
    expect(scanLimitFor({...PAID, plan: "mystery" as never, bonus_scans: 0}, NOW)).toBe(10);
  });
});

describe("an org's own monthly limit", () => {
  it("replaces the plan's limit on a paid plan, with given scans on top", () => {
    expect(scanLimitFor({...PAID, monthly_scan_limit: 800}, NOW)).toBe(840);
    expect(scanLimitFor({...PAID, monthly_scan_limit: 800, bonus_scans: 0}, NOW)).toBe(800);
  });

  it("does nothing on Free", () => {
    expect(scanLimitFor({...PAID, plan: "free", monthly_scan_limit: 800, bonus_scans: 0}, NOW)).toBe(10);
  });
});

describe("scansLeftAfterClaim", () => {
  const month = new Date().toISOString().slice(0, 7);
  const org = {...COMPED, scan_month: month, scan_count_month: 48};

  it("counts the scan just claimed, plus bought scans", () => {
    expect(scansLeftAfterClaim(org, 50, 0)).toBe(1);
    expect(scansLeftAfterClaim(org, 50, 100)).toBe(101);
  });

  it("shows only bought scans once the monthly ones are used", () => {
    expect(scansLeftAfterClaim({...org, scan_count_month: 50}, 50, 99)).toBe(99);
  });

  it("treats a counter from an earlier month as unused", () => {
    expect(scansLeftAfterClaim({...org, scan_month: "2020-01"}, 50, 0)).toBe(49);
  });
});
