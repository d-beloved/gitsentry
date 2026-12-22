import {scanLimitFor} from "../scanLimit";

const NOW = new Date("2026-08-15T12:00:00Z");
const PAID = {
  plan: "pro" as const, scan_month: "2026-07", paddle_subscription_id: "sub_1",
  bonus_scans: 40, bonus_scans_month: "2026-07",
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
