import { supabase } from "../db/client";
import { attachRepos, removedRepoFields, type InstalledRepo } from "../db/queries";

export async function handleInstallation(
  payload: Record<string, unknown>,
): Promise<void> {
  const action = payload.action as string;
  const installation = payload.installation as Record<string, unknown>;
  const sender = payload.sender as Record<string, unknown>;
  const repositories = (payload.repositories as Array<Record<string, unknown>>) ?? [];
  const account = installation.account as Record<string, unknown>;

  if (action === "created" || action === "unsuspend") {
    const { data: org, error: orgErr } = await supabase
      .from("orgs")
      .upsert(
        {
          github_id: account.id,
          login: account.login,
          avatar_url: (account.avatar_url as string | null) ?? null,
        },
        { onConflict: "github_id" },
      )
      .select("id")
      .single();

    if (orgErr) throw new Error(`[installation] org upsert failed: ${orgErr.message}`);

    const { error: installErr } = await supabase
      .from("installations")
      .upsert(
        {
          github_install_id: installation.id,
          org_id: (org as { id: string }).id,
          installer_github_id: sender.id,
        },
        { onConflict: "github_install_id" },
      );

    if (installErr)
      throw new Error(`[installation] record upsert failed: ${installErr.message}`);

    const { relinked } = await attachRepos(
      (org as { id: string }).id,
      installation.id as number,
      repositories as unknown as InstalledRepo[],
    );

    console.log(
      `[installation] installed on ${account.login} (${account.type}) by github:${sender.id} — install_id=${installation.id}, repos=${repositories.length}, relinked=${relinked}`,
    );
  }

  if (action === "suspend") {
    const { error: repoErr } = await supabase
      .from("repos")
      .update({ is_active: false })
      .eq("installation_id", installation.id);

    if (repoErr)
      throw new Error(`[installation] repo deactivation failed: ${repoErr.message}`);

    console.log(
      `[installation] suspended on ${account.login} — install_id=${installation.id}`,
    );
  }

  if (action === "deleted") {
    // Soft delete: a re-install (or the repo moving to another account) re-links them.
    const fields = removedRepoFields();
    const { error: repoErr } = await supabase
      .from("repos")
      .update(fields)
      .eq("installation_id", installation.id)
      .is("removed_at", null);

    if (repoErr)
      throw new Error(`[installation] repo removal failed: ${repoErr.message}`);

    const { error } = await supabase
      .from("installations")
      .delete()
      .eq("github_install_id", installation.id);

    if (error) throw new Error(`[installation] delete failed: ${error.message}`);

    console.log(
      `[installation] deleted on ${account.login} — install_id=${installation.id}, repos kept until ${fields.purge_after}`,
    );
  }
}
