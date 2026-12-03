import {refundScanSlot} from "../db/queries";

// Paddle sets plan:"free" on lapse; status tells a lapsed payer from a free org.
const LAPSED_SUBSCRIPTION_STATUSES = new Set(["canceled", "past_due", "paused", "payment_failed"]);

type OrgPlan = {plan?: string | null; subscription_status?: string | null} | null | undefined;

export function isLapsedSubscription(org: OrgPlan): boolean {
  return !!org?.subscription_status && LAPSED_SUBSCRIPTION_STATUSES.has(org.subscription_status);
}

export type ManualScanBlock = "subscription_inactive" | "private_repo_free_plan";

/** Same gates as handlePR and the worker, for callers that claim quota themselves (the worker then skips its lapse check). */
export function manualScanBlockReason(org: OrgPlan, isPrivate: boolean): ManualScanBlock | null {
  if (isLapsedSubscription(org)) return "subscription_inactive";
  if (isPrivate && (!org || org.plan === "free")) return "private_repo_free_plan";
  return null;
}

/** Returns a slot claimed with tryClaimScan when no scan row ended up owning it. */
export async function releaseClaimedScanSlot(
  org: {id: string; plan?: string | null; scan_month?: string | null; paddle_subscription_id?: string | null},
  label: string,
): Promise<void> {
  await refundScanSlot(
    org.id, org.plan ?? "free", org.scan_month ?? null,
    !!org.paddle_subscription_id,
  ).catch((err: Error) => console.error(`[${label}] refundScanSlot failed:`, err.message));
}
