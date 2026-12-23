import {getProtectedBranches, saveDefaultBranch, saveProtectedBranches, type ProtectedBranches} from "../db/queries";
import {existingBranches, protectBranch, setupBranchProtection} from "./github";

/** Protected without asking. Exact names only: a feature branch must never match. */
export const USUAL_BRANCHES = ["main", "master", "dev", "develop", "staging", "production", "prod"];

/** Every branch of a repo that may require our check. */
export function branchesWithCheck(repo: {default_branch: string | null; protected_branches: ProtectedBranches | null}): string[] {
  const extras = Object.entries(repo.protected_branches ?? {}).filter(([, v]) => v !== "off").map(([b]) => b);
  return [...new Set([repo.default_branch ?? "main", ...extras])];
}

/** Re-read before each write, so a change made in the dashboard meanwhile is kept. */
async function record(repoFullName: string, change: (saved: ProtectedBranches) => void): Promise<void> {
  const saved = await getProtectedBranches(repoFullName);
  change(saved);
  await saveProtectedBranches(repoFullName, saved);
}

/** Requires our check on the default branch and the usual shared ones. Branches already on record are left alone. */
export async function protectRepo(repoFullName: string, installationId: number): Promise<void> {
  const defaultBranch = await setupBranchProtection(repoFullName, installationId);
  await saveDefaultBranch(repoFullName, defaultBranch);

  const saved = await getProtectedBranches(repoFullName);
  const unseen = USUAL_BRANCHES.filter((b) => b !== defaultBranch && !(b in saved));
  for (const branch of await existingBranches(repoFullName, unseen, installationId)) {
    // Recorded first, so a rule we made is never forgotten.
    await record(repoFullName, (r) => { r[branch] ??= null; });
    try {
      const created = await protectBranch(repoFullName, branch, installationId);
      await record(repoFullName, (r) => { if (r[branch] === null) r[branch] = created; });
    } catch (err) {
      await record(repoFullName, (r) => { if (r[branch] === null) delete r[branch]; });
      throw err;
    }
  }
}
