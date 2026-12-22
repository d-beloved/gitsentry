import {claimQuotaAlert, getQuotaAlertTarget} from "../db/queries";
import {sendQuotaAlert} from "./notifier";

/** Call after claiming a scan. Never throws: a warning must not affect the scan. */
export async function warnIfQuotaLow(orgId: string, scanLimit: number, plan: string): Promise<void> {
  try {
    const alert = await claimQuotaAlert(orgId, scanLimit);
    if (!alert) return;
    const target = await getQuotaAlertTarget(orgId);
    await sendQuotaAlert(target, {...alert, limit: scanLimit, plan});
  } catch (err) {
    console.error("[quota-alert] failed:", (err as Error).message);
  }
}
