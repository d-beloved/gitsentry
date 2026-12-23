import {effectiveQuotaPeriod, usageThisPeriod} from "./quotaPeriod";
import type {OrgWithUsage} from "../db/types";

export const PLAN_SCAN_LIMITS: Record<string, number> = {free: 10, starter: 50, pro: 500};

type LimitOrg = Pick<
  OrgWithUsage,
  "plan" | "scan_month" | "paddle_subscription_id" | "bonus_scans" | "bonus_scans_month" | "monthly_scan_limit"
>;

function monthlyLimit(org: LimitOrg | null | undefined): number {
  const plan = org?.plan ?? "free";
  if (plan !== "free" && org?.monthly_scan_limit) return org.monthly_scan_limit;
  return PLAN_SCAN_LIMITS[plan] ?? PLAN_SCAN_LIMITS.free;
}

/** Monthly limit plus any scans given to this org for the current period; given scans expire at the reset. */
export function scanLimitFor(org: LimitOrg | null | undefined, now?: Date): number {
  const planLimit = monthlyLimit(org);
  if (!org?.bonus_scans || !org.bonus_scans_month) return planLimit;

  const period = effectiveQuotaPeriod({
    plan: org.plan,
    anchor: org.scan_month,
    hasPaddleSubscription: !!org.paddle_subscription_id,
    now,
  });
  return org.bonus_scans_month === period ? planLimit + Math.max(0, org.bonus_scans) : planLimit;
}

/** Scans left once the scan just claimed is counted. `org` was read before the claim, `packScans` after it. */
export function scansLeftAfterClaim(
  org: LimitOrg & Pick<OrgWithUsage, "scan_count_month">,
  limit: number,
  packScans: number,
): number {
  const usedBefore = usageThisPeriod({
    plan: org.plan,
    anchor: org.scan_month,
    hasPaddleSubscription: !!org.paddle_subscription_id,
    count: org.scan_count_month,
  });
  return Math.max(0, limit - usedBefore - 1) + packScans;
}
