import {effectiveQuotaPeriod} from "./quotaPeriod";
import type {OrgWithUsage} from "../db/types";

const PLAN_SCAN_LIMITS: Record<string, number> = {free: 10, starter: 50, pro: 500};

type LimitOrg = Pick<
  OrgWithUsage,
  "plan" | "scan_month" | "paddle_subscription_id" | "bonus_scans" | "bonus_scans_month"
>;

/** Plan limit plus any scans given to this org for the current period; given scans expire at the reset. */
export function scanLimitFor(org: LimitOrg | null | undefined, now?: Date): number {
  const planLimit = PLAN_SCAN_LIMITS[org?.plan ?? "free"] ?? PLAN_SCAN_LIMITS.free;
  if (!org?.bonus_scans || !org.bonus_scans_month) return planLimit;

  const period = effectiveQuotaPeriod({
    plan: org.plan,
    anchor: org.scan_month,
    hasPaddleSubscription: !!org.paddle_subscription_id,
    now,
  });
  return org.bonus_scans_month === period ? planLimit + Math.max(0, org.bonus_scans) : planLimit;
}
