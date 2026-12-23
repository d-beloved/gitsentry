import {endGivenPlan, getEndedPlanOrgs, getProtectedRepos, type EndedPlanOrg} from "../db/queries";
import {branchesWithCheck} from "./branchProtection";
import {removeBranchProtection} from "./github";

// Past this, the plan ends even if a repo still refuses the clean-up.
const CLEANUP_GRACE_MS = 24 * 60 * 60_000;

/** Free posts no check, so one left required would block that repo's PRs. Returns false if any branch failed. */
async function removeRequiredChecks(org: EndedPlanOrg): Promise<boolean> {
  let ok = true;
  for (const repo of await getProtectedRepos(org.id)) {
    for (const branch of branchesWithCheck(repo)) {
      try {
        await removeBranchProtection(repo.full_name, branch, repo.installation_id);
      } catch (err) {
        ok = false;
        console.error(`[plan-ends] check removal failed for ${repo.full_name}@${branch}:`, (err as Error).message);
      }
    }
  }
  return ok;
}

/** Moves orgs whose given plan has reached its end date back to Free. Returns how many. */
export async function endGivenPlans(now: Date = new Date()): Promise<number> {
  let ended = 0;
  for (const org of await getEndedPlanOrgs()) {
    try {
      const overdue = now.getTime() - new Date(org.plan_ends_at).getTime() > CLEANUP_GRACE_MS;
      if (org.plan === "pro" && !(await removeRequiredChecks(org)) && !overdue) continue;
      if (await endGivenPlan(org)) {
        ended++;
        console.log(`[plan-ends] ${org.login}: ${org.plan} ended, now on free`);
      }
    } catch (err) {
      console.error(`[plan-ends] failed for ${org.login}:`, (err as Error).message);
    }
  }
  return ended;
}

/** Hourly. */
export function startPlanEnds(): NodeJS.Timeout {
  let running = false;
  const pass = (): void => {
    if (running) return;
    running = true;
    endGivenPlans()
      .catch((err: Error) => console.error("[plan-ends] pass failed:", err.message))
      .finally(() => {
        running = false;
      });
  };
  pass();
  const timer = setInterval(pass, 60 * 60_000);
  timer.unref();
  return timer;
}
