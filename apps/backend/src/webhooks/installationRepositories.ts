import { supabase } from "../db/client";
import {
  attachRepos,
  getOrgByInstallationId,
  removedRepoFields,
  type InstalledRepo,
  type ProtectedBranches,
} from "../db/queries";
import { protectRepo } from "../lib/branchProtection";
import { removeBranchProtection } from "../lib/github";

export async function handleInstallationRepositories(
  payload: Record<string, unknown>,
): Promise<void> {
  const action = payload.action as string;
  const installation = payload.installation as Record<string, unknown>;
  const repositoriesAdded =
    (payload.repositories_added as Array<Record<string, unknown>>) ?? [];
  const repositoriesRemoved =
    (payload.repositories_removed as Array<Record<string, unknown>>) ?? [];

  const installationId = installation.id as number;

  const org = await getOrgByInstallationId(installationId);
  if (!org) {
    console.warn(
      `[installation_repositories] No org found for install_id=${installationId}`,
    );
    return;
  }

  if (action === "added" && repositoriesAdded.length) {
    const { relinked } = await attachRepos(
      org.id,
      installationId,
      repositoriesAdded as unknown as InstalledRepo[],
    );

    console.log(
      `[installation_repositories] added ${repositoriesAdded.length} repos to org ${org.id} (relinked=${relinked})`,
    );

    if (org.plan === "pro") {
      await Promise.allSettled(
        repositoriesAdded.map((r) =>
          protectRepo(r.full_name as string, installationId).catch((err: Error) =>
              console.error(
                `[installation_repositories] branch protection setup failed for ${r.full_name}:`,
                err.message,
              ),
            ),
        ),
      );
    }
  }

  if (action === "removed" && repositoriesRemoved.length) {
    const githubIds = repositoriesRemoved.map((r) => r.id as number);

    if (org.plan === "pro") {
      const { data: repoDetails } = await supabase
        .from("repos")
        .select("full_name, default_branch, protected_branches")
        .in("github_id", githubIds)
        .eq("installation_id", installationId);

      if (repoDetails?.length) {
        await Promise.allSettled(
          (repoDetails as Array<{
            full_name: string;
            default_branch: string | null;
            protected_branches: ProtectedBranches | null;
          }>).flatMap((r) => {
            const extras = Object.entries(r.protected_branches ?? {}).filter(([, v]) => v !== "off").map(([b]) => b);
            return [...new Set([r.default_branch ?? "main", ...extras])].map((branch) =>
              removeBranchProtection(r.full_name, branch, installationId).catch((err: Error) =>
                console.error(
                  `[installation_repositories] branch protection removal failed for ${r.full_name}@${branch}:`,
                  err.message,
                ),
              ),
            );
          }),
        );
      }
    }

    // Scoped to this installation: a transferred repo may already be re-linked elsewhere.
    const { error } = await supabase
      .from("repos")
      .update(removedRepoFields())
      .in("github_id", githubIds)
      .eq("installation_id", installationId)
      .is("removed_at", null);

    if (error)
      throw new Error(`[installation_repositories] remove failed: ${error.message}`);

    console.log(
      `[installation_repositories] deactivated ${repositoriesRemoved.length} repos from org ${org.id}`,
    );
  }
}
