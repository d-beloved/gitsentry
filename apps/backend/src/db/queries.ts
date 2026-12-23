import {supabase} from "./client";
import {countBySeverity} from "../lib/scorer";
import {effectiveQuotaPeriod} from "../lib/quotaPeriod";
import {matchExisting, type DedupeCandidate} from "../lib/dedupe";
import {DEFAULT_SCAN_SETTINGS, parseScanSettings, type RepoScanSettings} from "../lib/repoSettings";
import {BilledError} from "../../../../packages/ai-provider/types";
import type {Finding} from "../../../../packages/scanner-contract/types";
import type {
  OrgRow,
  RepoRow,
  ScanRow,
  PublicStatsRow,
  OrgWithUsage,
} from "./types";

// Repos

export async function getOrCreateOrg(params: {
  githubId: number;
  login: string;
  avatarUrl: string | null;
}): Promise<{id: string}> {
  const {data, error} = await supabase
    .from("orgs")
    .upsert(
      {
        github_id: params.githubId,
        login: params.login,
        avatar_url: params.avatarUrl,
      },
      {onConflict: "github_id"},
    )
    .select("id")
    .single();

  if (error) throw new Error(`getOrCreateOrg: ${error.message}`);
  return data as {id: string};
}

export async function getOrCreateRepo(
  repoFullName: string,
  repoGithubId: number,
  orgId: string | null = null,
  installationId: number | null = null,
  isPrivate: boolean = false,
  isActive: boolean | null = null,
): Promise<RepoRow> {
  const upsertData: Record<string, unknown> = {
    github_id: repoGithubId,
    full_name: repoFullName,
    is_private: isPrivate,
  };
  if (orgId) upsertData.org_id = orgId;
  if (installationId) upsertData.installation_id = installationId;
  if (isActive !== null) upsertData.is_active = isActive;

  const {data, error} = await supabase
    .from("repos")
    .upsert(upsertData, {onConflict: "github_id"})
    .select()
    .single();

  if (error) throw new Error(`getOrCreateRepo: ${error.message}`);
  return data as RepoRow;
}

export async function getOrgByInstallationId(
  installationId: number,
): Promise<OrgWithUsage | null> {
  const {data} = await supabase
    .from("installations")
    .select("org_id, orgs(id, plan, subscription_status, scan_count_month, scan_month, bonus_scans, bonus_scans_month, monthly_scan_limit, sweep_trials_used, sweep_count_month, sweep_month, paddle_subscription_id)")
    .eq("github_install_id", installationId)
    .single();
  return (data?.orgs as unknown as OrgWithUsage) ?? null;
}

export const REPO_GRACE_DAYS = 30;

/** Soft-delete fields: the repo and its history are kept until purge_after. */
export function removedRepoFields(now: Date = new Date()): {
  is_active: false;
  removed_at: string;
  purge_after: string;
} {
  return {
    is_active: false,
    removed_at: now.toISOString(),
    purge_after: new Date(now.getTime() + REPO_GRACE_DAYS * 86_400_000).toISOString(),
  };
}

export interface InstalledRepo {
  id: number;
  full_name: string;
  private?: boolean;
}

// Known github_ids (kept in the grace period, or transferred) are re-linked with their
// history and watch settings; the rest are inserted inactive.
export async function attachRepos(
  orgId: string,
  installationId: number,
  repos: InstalledRepo[],
): Promise<{relinked: number; inserted: number}> {
  if (!repos.length) return {relinked: 0, inserted: 0};

  const {data: existing, error: selErr} = await supabase
    .from("repos")
    .select("github_id, removed_at")
    .in("github_id", repos.map((r) => r.id));
  if (selErr) throw new Error(`attachRepos: lookup failed: ${selErr.message}`);

  const removedAt = new Map(
    ((existing ?? []) as {github_id: number; removed_at: string | null}[]).map((r) => [
      Number(r.github_id),
      r.removed_at,
    ]),
  );
  const known = repos.filter((r) => removedAt.has(r.id));
  const fresh = repos.filter((r) => !removedAt.has(r.id));

  await Promise.all(
    known.map(async (r) => {
      const {error} = await supabase
        .from("repos")
        .update({
          org_id: orgId,
          installation_id: installationId,
          full_name: r.full_name,
          is_private: r.private ?? false,
          removed_at: null,
          purge_after: null,
          ...(removedAt.get(r.id) ? {is_active: true} : {}),
        })
        .eq("github_id", r.id);
      if (error) throw new Error(`attachRepos: re-link ${r.full_name} failed: ${error.message}`);
    }),
  );

  if (fresh.length) {
    const {error} = await supabase.from("repos").upsert(
      fresh.map((r) => ({
        github_id: r.id,
        full_name: r.full_name,
        org_id: orgId,
        installation_id: installationId,
        is_private: r.private ?? false,
        is_active: false,
      })),
      {onConflict: "github_id"},
    );
    if (error) throw new Error(`attachRepos: insert failed: ${error.message}`);
  }

  return {relinked: known.length, inserted: fresh.length};
}

export interface ExpiredRepo {
  id: string;
  full_name: string;
}

export async function getExpiredRepos(limit: number): Promise<ExpiredRepo[]> {
  const {data, error} = await supabase
    .from("repos")
    .select("id, full_name")
    .lt("purge_after", new Date().toISOString())
    .order("purge_after", {ascending: true})
    .limit(limit);
  if (error) throw new Error(`getExpiredRepos: ${error.message}`);
  return (data ?? []) as ExpiredRepo[];
}

export interface CorpusSourceFinding {
  severity: string;
  category: string;
  description: string;
  fix_suggestion: string;
  is_false_positive: boolean | null;
  file_path: string | null;
}

export async function getRepoFindingsPage(
  repoId: string,
  from: number,
  pageSize: number,
): Promise<CorpusSourceFinding[]> {
  const {data, error} = await supabase
    .from("findings")
    .select("severity, category, description, fix_suggestion, is_false_positive, file_path")
    .eq("repo_id", repoId)
    .order("id", {ascending: true})
    .range(from, from + pageSize - 1);
  if (error) throw new Error(`getRepoFindingsPage: ${error.message}`);
  return (data ?? []) as CorpusSourceFinding[];
}

export async function insertTrainingCorpus(rows: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const {error} = await supabase.from("training_corpus").insert(rows.slice(i, i + 500));
    if (error) throw new Error(`insertTrainingCorpus: ${error.message}`);
  }
}

/** False when the repo was re-linked (purge_after cleared) since it was selected. */
export async function deleteExpiredRepo(repoId: string): Promise<boolean> {
  const {data, error} = await supabase
    .from("repos")
    .delete()
    .eq("id", repoId)
    .lt("purge_after", new Date().toISOString())
    .select("id");
  if (error) throw new Error(`deleteExpiredRepo: ${error.message}`);
  return !!data?.length;
}

// Scans

export async function getRepoIdByFullName(repoFullName: string): Promise<string | null> {
  const {data} = await supabase
    .from("repos")
    .select("id")
    .eq("full_name", repoFullName)
    .order("created_at", {ascending: false})
    .limit(1)
    .maybeSingle();
  return (data as {id: string} | null)?.id ?? null;
}

/** Never throws: without its settings a repo is scanned in full and blocks on any issue. */
export async function getScanSettings(repo: {id: string} | {githubId: number}): Promise<RepoScanSettings> {
  try {
    const query = supabase.from("repos").select("scan_settings");
    const {data, error} = await ("id" in repo
      ? query.eq("id", repo.id)
      : query.eq("github_id", repo.githubId)
    ).maybeSingle();
    if (error) throw new Error(error.message);
    return parseScanSettings((data as {scan_settings?: unknown} | null)?.scan_settings);
  } catch (err) {
    console.error("[db] getScanSettings failed, using defaults:", (err as Error).message);
    return DEFAULT_SCAN_SETTINGS;
  }
}

export async function scanExistsForCommit(
  repoFullName: string,
  commitSha: string,
): Promise<boolean> {
  // full_name isn't unique (a recreated repo keeps the old row), so check every match.
  const {data: repos} = await supabase
    .from("repos")
    .select("id")
    .eq("full_name", repoFullName);

  const repoIds = ((repos ?? []) as {id: string}[]).map((r) => r.id);
  if (!repoIds.length) return false;

  const {data} = await supabase
    .from("scans")
    .select("id")
    .in("repo_id", repoIds)
    .eq("commit_sha", commitSha)
    .limit(1);

  return !!data?.length;
}

export interface CommitScan {
  repo_id: string;
  trigger_ref: string;
  status: string;
  failure_reason: string | null;
}

/** The commit's PR scans, newest first. */
export async function getScansForCommit(repoFullName: string, commitSha: string): Promise<CommitScan[]> {
  const {data, error} = await supabase
    .from("scans")
    .select("repo_id, trigger_ref, status, failure_reason, repos!scans_repo_id_fkey!inner(full_name)")
    .eq("repos.full_name", repoFullName)
    .eq("trigger_type", "pull_request")
    .eq("commit_sha", commitSha)
    .order("created_at", {ascending: false});
  if (error) throw new Error(`getScansForCommit: ${error.message}`);
  return (data ?? []) as unknown as CommitScan[];
}

export interface InstalledRepoPlan {
  id: string;
  full_name: string;
  installation_id: number;
  org: {plan: string | null; subscription_status: string | null};
}

/** Every repo the app is installed on, with its org's plan. */
export async function getInstalledRepos(pageSize = 1000): Promise<InstalledRepoPlan[]> {
  const repos: InstalledRepoPlan[] = [];
  for (let from = 0; ; from += pageSize) {
    const {data, error} = await supabase
      .from("repos")
      .select("id, full_name, installation_id, org:orgs!inner(plan, subscription_status)")
      .eq("is_active", true)
      .is("removed_at", null)
      .not("installation_id", "is", null)
      .order("id", {ascending: true})
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`getInstalledRepos: ${error.message}`);
    const page = (data ?? []) as unknown as InstalledRepoPlan[];
    repos.push(...page);
    if (page.length < pageSize) return repos;
  }
}

/** True if this call took the key; false if another delivery already holds it. */
export async function claimWebhookKey(key: string): Promise<boolean> {
  const {error} = await supabase.from("webhook_claims").insert({key});
  if (!error) return true;
  if (error.code === "23505") return false;
  // Fail open (e.g. migration not yet run): the scan-exists check still guards most duplicates.
  console.error(`[webhook] claim ${key} failed:`, error.message);
  return true;
}

export async function releaseWebhookKey(key: string): Promise<void> {
  const {error} = await supabase.from("webhook_claims").delete().eq("key", key);
  if (error) console.error(`[webhook] release ${key} failed:`, error.message);
}

export async function purgeWebhookClaims(olderThanDays: number): Promise<void> {
  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
  const {error} = await supabase.from("webhook_claims").delete().lt("created_at", cutoff);
  if (error) console.error("[webhook] claim purge failed:", error.message);
}

export async function saveScan(params: {
  repoFullName: string;
  repoGithubId: number;
  repoOwner: {githubId: number; login: string; avatarUrl: string | null} | null;
  installationId?: number | null;
  isPrivate?: boolean;
  triggerType: string;
  triggerRef: string;
  commitSha: string;
  author: string | null;
  filesChanged?: number;
  linesAdded?: number;
}): Promise<ScanRow> {
  const {
    repoFullName,
    repoGithubId,
    repoOwner,
    installationId = null,
    isPrivate = false,
    triggerType,
    triggerRef,
    commitSha,
    author,
    filesChanged = 0,
    linesAdded = 0,
  } = params;

  let orgId: string | null = null;
  if (repoOwner) {
    const org = await getOrCreateOrg({
      githubId: repoOwner.githubId,
      login: repoOwner.login,
      avatarUrl: repoOwner.avatarUrl,
    });
    orgId = org.id;
  }

  const repo = await getOrCreateRepo(
    repoFullName,
    repoGithubId,
    orgId,
    installationId,
    isPrivate,
    true,
  );

  const {data, error} = await supabase
    .from("scans")
    .insert({
      repo_id: repo.id,
      trigger_type: triggerType,
      trigger_ref: triggerRef,
      commit_sha: commitSha,
      author,
      files_changed: filesChanged,
      lines_added: linesAdded,
      status: "pending",
    })
    .select()
    .single();

  if (error) throw new Error(`saveScan: ${error.message}`);
  return data as ScanRow;
}

/** Kept in step with GitHub, so a downgrade removes the check from the branch that has it. */
export async function saveDefaultBranch(repoFullName: string, branch: string): Promise<void> {
  const {error} = await supabase
    .from("repos")
    .update({default_branch: branch})
    .eq("full_name", repoFullName);
  if (error) throw new Error(`saveDefaultBranch: ${error.message}`);
}

/** Branch → whether we created its GitHub rule (null = unknown), or "off" when the team turned it off. */
export type ProtectedBranches = Record<string, boolean | null | "off">;

export async function getProtectedBranches(repoFullName: string): Promise<ProtectedBranches> {
  const {data, error} = await supabase
    .from("repos")
    .select("protected_branches")
    .eq("full_name", repoFullName)
    .is("removed_at", null)
    .maybeSingle();
  if (error) throw new Error(`getProtectedBranches: ${error.message}`);
  if (!data) throw new Error("getProtectedBranches: repo not found");
  return (data as {protected_branches: ProtectedBranches | null}).protected_branches ?? {};
}

export async function saveProtectedBranches(repoFullName: string, branches: ProtectedBranches): Promise<void> {
  const {error} = await supabase
    .from("repos")
    .update({protected_branches: branches})
    .eq("full_name", repoFullName)
    .is("removed_at", null);
  if (error) throw new Error(`saveProtectedBranches: ${error.message}`);
}

/** Scans whose findings stand: those that ran, and repeats answered from an earlier scan. */
const ANSWERED_SCAN = "status.eq.complete,failure_reason.eq.already_scanned";

export type ScanStatus = "complete" | "failed" | "skipped";

// 'skipped' reasons are benign (intentionally not run); 'failed' reasons are real pipeline errors.
export type ScanFailureReason =
  | "quota_exceeded"
  | "subscription_inactive"
  | "no_org"
  | "no_diff"
  | "already_scanned"
  | "ignored_paths"
  | "ai_error"
  | "pipeline_error";

export async function updateScanStatus(
  scanId: string,
  issues: Array<{severity: string}>,
  durationMs: number = 0,
  status: ScanStatus = "complete",
  opts?: {
    tokensIn?: number;
    tokensOut?: number;
    modelName?: string;
    failureReason?: ScanFailureReason;
    creditRefunded?: boolean;
    /** Admin-only; never shown to customers. */
    errorDetail?: string;
    /** Files this scan read; only findings in these can be marked stale. Omit to supersede nothing. */
    examinedPaths?: string[];
    /** Findings in those files whose own code was not read, so they stay open. */
    stillOpen?: string[];
  },
): Promise<boolean> {
  const {critical, high, medium, low} = countBySeverity(issues);
  const hasTokens = opts?.tokensIn != null || opts?.tokensOut != null;
  // Cap so one runaway error (e.g. a stringified HTML error page) can't bloat the row.
  const errorDetail = opts?.errorDetail?.slice(0, 2000) ?? null;

  const {data, error} = await supabase
    .from("scans")
    .update({
      status,
      findings_count: issues.length,
      critical_count: critical,
      high_count: high,
      medium_count: medium,
      low_count: low,
      duration_ms: durationMs,
      // Cleared on success so a retry that completes leaves no stale reason behind.
      failure_reason: opts?.failureReason ?? null,
      error_detail: errorDetail,
      ...(opts?.creditRefunded != null ? { credit_refunded: opts.creditRefunded } : {}),
      ...(hasTokens ? { tokens_in: opts?.tokensIn ?? 0, tokens_out: opts?.tokensOut ?? 0, ai_model: opts?.modelName ?? null } : {}),
    })
    .eq("id", scanId)
    // Tombstone guard: a reaped (refunded) scan must not flip back to 'complete'. Keyed on
    // reaped_at, not status, so a Bull retry can still overwrite its own earlier failure.
    .is("reaped_at", null)
    .select("id");

  if (error) throw new Error(`updateScanStatus: ${error.message}`);

  const written = (data?.length ?? 0) > 0;
  if (!written) {
    console.warn(
      `[db] updateScanStatus(${status}) skipped for scan ${scanId} — row was reaped`,
    );
    return false;
  }

  if (status === "complete") {
    updatePublicStats({findings: issues.length, critical}).catch((err) => {
      console.error("[stats] update failed:", err);
    });
    markStaleFindings(scanId, opts?.examinedPaths ?? [], opts?.stillOpen ?? []).catch((err) => {
      console.error("[staleness] mark stale failed:", err);
    });
  }

  return true;
}

// AI usage ledger: one row per provider call, for total-spend accounting.

export type AiUsageSurface = "pr_scan" | "security_sweep" | "discovery" | "classifier" | "eval";

export async function recordAiUsage(params: {
  surface: AiUsageSurface;
  model: string;
  tokensIn: number;
  tokensOut: number;
  scanId?: string | null;
  repoId?: string | null;
}): Promise<void> {
  if (params.tokensIn === 0 && params.tokensOut === 0) return;

  const {error} = await supabase.from("ai_usage").insert({
    surface: params.surface,
    model: params.model,
    tokens_in: params.tokensIn,
    tokens_out: params.tokensOut,
    scan_id: params.scanId ?? null,
    repo_id: params.repoId ?? null,
  });

  if (error) console.error("[ai_usage] recordAiUsage failed:", error.message);
}

/** Books a call that was billed and then failed; a no-op for errors that cost nothing. */
export function recordFailedAiUsage(
  err: unknown,
  where: {surface: AiUsageSurface; scanId?: string | null; repoId?: string | null},
): void {
  if (!(err instanceof BilledError)) return;
  recordAiUsage({...where, model: err.model, tokensIn: err.tokensIn, tokensOut: err.tokensOut}).catch(
    (e: Error) => console.error("[ai_usage] recordFailedAiUsage failed:", e.message),
  );
}

// Findings

function findingColumns(issue: Finding) {
  return {
    severity: issue.severity,
    category: issue.category,
    file_path: issue.file_path,
    line_number: issue.line_number ?? null,
    code_snippet: issue.code_snippet ?? null,
    description: issue.description,
    fix_suggestion: issue.fix_suggestion,
    affected_component: issue.affected_component ?? null,
    exploitation_scenario: issue.exploitation_scenario ?? null,
    impact: issue.impact ?? null,
    evidence: issue.evidence ?? null,
    confidence: issue.confidence ?? null,
    attacker_profile: issue.attacker_profile ?? null,
  };
}

export async function saveFindings(
  scanId: string,
  issues: Finding[],
): Promise<Finding[]> {
  if (!issues.length) return [];

  const {data: scan, error: scanErr} = await supabase
    .from("scans")
    .select("repo_id, trigger_type, trigger_ref")
    .eq("id", scanId)
    .single();

  if (scanErr)
    throw new Error(`saveFindings: could not fetch scan: ${scanErr.message}`);

  const {repo_id: repoId, trigger_type, trigger_ref} = scan as {
    repo_id: string;
    trigger_type: string;
    trigger_ref: string;
  };

  // Dedupe is best-effort: if the lookup fails, save everything rather than lose a finding.
  const candidates = await getDedupeCandidates(
    repoId,
    scanId,
    {trigger_type, trigger_ref},
    [...new Set(issues.map((i) => i.file_path))],
  ).catch((err: Error) => {
    console.error("[findings] dedupe lookup failed — saving without it:", err.message);
    return [] as DedupeCandidate[];
  });
  const matches = issues.map((issue) => matchExisting(issue, candidates));

  const rows = issues.map((issue, index) => {
    const match = matches[index];
    const linked = match?.kind === "dismissed" || match?.kind === "duplicate";
    return {
      scan_id: scanId,
      repo_id: repoId,
      ...findingColumns(issue),
      duplicate_of: linked ? match.canonicalId : null,
      is_false_positive: match?.kind === "dismissed",
    };
  });

  const {data, error} = await supabase
    .from("findings")
    .insert(rows)
    .select("id");
  if (error) throw new Error(`saveFindings: ${error.message}`);

  const inserted = data as Array<{id: string}>;
  const saved = issues.map((issue, index) => ({
    ...issue,
    id: inserted?.[index]?.id,
    duplicate_of: rows[index].duplicate_of,
    is_false_positive: rows[index].is_false_positive,
  }));

  // The new row takes over as the group's canonical; the old one is about to go stale.
  for (const [index, match] of matches.entries()) {
    const newId = saved[index].id;
    if (match?.kind !== "supersedes" || !newId) continue;
    const {error: moveErr} = await supabase
      .from("findings")
      .update({duplicate_of: newId})
      .eq("duplicate_of", match.canonicalId);
    if (moveErr) console.error("[findings] re-pointing duplicates failed:", moveErr.message);
  }

  return saved;
}

/** Lists issues first found by another scan under this one, linked to the original. */
export async function saveInheritedFindings(
  scanId: string,
  repoId: string,
  issues: Finding[],
): Promise<Finding[]> {
  if (!issues.length) return [];
  const {data, error} = await supabase
    .from("findings")
    .insert(
      issues.map((issue) => ({
        scan_id: scanId,
        repo_id: repoId,
        ...findingColumns(issue),
        duplicate_of: issue.duplicate_of ?? null,
      })),
    )
    .select("id");
  if (error) throw new Error(`saveInheritedFindings: ${error.message}`);
  return issues.map((issue, i) => ({...issue, id: (data as Array<{id: string}>)[i]?.id}));
}

export interface ScannedChange {
  scan_id: string;
  file_path: string;
  fingerprint: string;
  created_at: string;
}

export type ScannedFinding = Finding & {
  scan_id: string;
  is_stale?: boolean;
};

// Supabase returns at most this many rows, so a full page may be missing some.
const ROW_LIMIT = 1000;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function recordScannedChanges(
  repoId: string,
  scanId: string,
  changes: Array<{path: string; fingerprint: string}>,
): Promise<void> {
  for (const part of chunk(changes, 500)) {
    const {error} = await supabase.from("scanned_changes").upsert(
      part.map((c) => ({
        repo_id: repoId,
        scan_id: scanId,
        file_path: c.path,
        fingerprint: c.fingerprint,
      })),
      {onConflict: "repo_id,fingerprint,scan_id", ignoreDuplicates: true},
    );
    if (error) throw new Error(`recordScannedChanges: ${error.message}`);
  }
}

/** Every earlier reading of these changes, or null as soon as one has never been read. */
export async function findScannedChanges(
  repoId: string,
  fingerprints: string[],
): Promise<ScannedChange[] | null> {
  const rows: ScannedChange[] = [];
  for (const part of chunk(fingerprints, 50)) {
    const {data, error} = await supabase
      .from("scanned_changes")
      .select("scan_id, file_path, fingerprint, created_at")
      .eq("repo_id", repoId)
      .in("fingerprint", part)
      .limit(ROW_LIMIT);
    if (error) throw new Error(`findScannedChanges: ${error.message}`);
    const found = (data ?? []) as ScannedChange[];
    const seen = new Set(found.map((r) => r.fingerprint));
    if (found.length >= ROW_LIMIT || part.some((f) => !seen.has(f))) return null;
    rows.push(...found);
  }
  return rows;
}

export async function getScannedChangesByScan(
  scanIds: string[],
  filePaths: string[],
): Promise<ScannedChange[]> {
  const wanted = new Set(filePaths);
  const rows: ScannedChange[] = [];
  for (const scanId of scanIds) {
    const {data, error} = await supabase
      .from("scanned_changes")
      .select("scan_id, file_path, fingerprint, created_at")
      .eq("scan_id", scanId)
      .limit(ROW_LIMIT);
    if (error) throw new Error(`getScannedChangesByScan: ${error.message}`);
    if ((data?.length ?? 0) >= ROW_LIMIT) throw new Error("getScannedChangesByScan: too many rows");
    rows.push(...((data ?? []) as ScannedChange[]).filter((r) => wanted.has(r.file_path)));
  }
  return rows;
}

/** Findings these scans raised in these files, open or closed, false positives excluded. */
export async function getFindingsInFiles(
  scanIds: string[],
  filePaths: string[],
): Promise<ScannedFinding[]> {
  const wanted = new Set(filePaths);
  const rows: ScannedFinding[] = [];
  for (const part of chunk(scanIds, 50)) {
    const {data, error} = await supabase
      .from("findings")
      .select("*")
      .in("scan_id", part)
      .eq("is_false_positive", false)
      .limit(ROW_LIMIT);
    if (error) throw new Error(`getFindingsInFiles: ${error.message}`);
    if ((data?.length ?? 0) >= ROW_LIMIT) throw new Error("getFindingsInFiles: too many rows");
    rows.push(...((data ?? []) as ScannedFinding[]).filter((f) => wanted.has(f.file_path)));
  }
  return rows;
}

export async function saveUnreadPaths(scanId: string, paths: string[]): Promise<void> {
  const {error} = await supabase.from("scans").update({unread_paths: paths}).eq("id", scanId);
  if (error) throw new Error(`saveUnreadPaths: ${error.message}`);
}

/** Files of this PR its last answered scan left unread. Best-effort: [] when unknown. */
export async function getUnreadPaths(
  repoId: string,
  prNumber: number,
  excludeScanId?: string,
): Promise<string[]> {
  let q = supabase
    .from("scans")
    .select("unread_paths")
    .eq("repo_id", repoId)
    .eq("trigger_type", "pull_request")
    .eq("trigger_ref", String(prNumber))
    .or(ANSWERED_SCAN);
  if (excludeScanId) q = q.neq("id", excludeScanId);
  const {data, error} = await q.order("created_at", {ascending: false}).limit(1).maybeSingle();
  if (error) {
    console.error("[scans] getUnreadPaths failed:", error.message);
    return [];
  }
  return (data as {unread_paths: string[] | null} | null)?.unread_paths ?? [];
}

export interface PRCommentTarget {
  repoId: string;
  prNumber: number;
  repoFullName: string;
  installationId: number;
}

/** The distinct PRs these scans belong to, with what's needed to edit their comment. */
export async function getPRCommentTargets(scanIds: string[]): Promise<PRCommentTarget[]> {
  if (!scanIds.length) return [];
  const {data, error} = await supabase
    .from("scans")
    .select("repo_id, trigger_ref, repos!scans_repo_id_fkey(full_name, installation_id)")
    .in("id", scanIds)
    .eq("trigger_type", "pull_request");
  if (error) throw new Error(`getPRCommentTargets: ${error.message}`);

  type Row = {repo_id: string; trigger_ref: string; repos: {full_name: string; installation_id: number | null} | null};
  const out = new Map<string, PRCommentTarget>();
  for (const row of (data ?? []) as unknown as Row[]) {
    const prNumber = parseInt(row.trigger_ref, 10);
    if (!row.repos?.installation_id || isNaN(prNumber)) continue;
    out.set(`${row.repo_id}#${prNumber}`, {
      repoId: row.repo_id,
      prNumber,
      repoFullName: row.repos.full_name,
      installationId: row.repos.installation_id,
    });
  }
  return [...out.values()];
}

/** The scan that owns the PR's current comment, and whether that comment is a scan result. */
export async function getLatestPRCommentScan(
  repoId: string,
  prNumber: number,
): Promise<{scanId: string; commentId: number; answered: boolean} | null> {
  const {data} = await supabase
    .from("scans")
    .select("id, gh_comment_id, status, failure_reason")
    .eq("repo_id", repoId)
    .eq("trigger_type", "pull_request")
    .eq("trigger_ref", String(prNumber))
    .not("gh_comment_id", "is", null)
    .order("created_at", {ascending: false})
    .limit(1)
    .maybeSingle();
  const row = data as {
    id: string; gh_comment_id: number; status: string; failure_reason: string | null;
  } | null;
  if (!row) return null;
  return {
    scanId: row.id,
    commentId: row.gh_comment_id,
    answered: row.status === "complete" || row.failure_reason === "already_scanned",
  };
}

/** The PR or branch each listed finding came from, keyed by finding id. */
export async function getFindingRefs(
  ids: string[],
): Promise<Map<string, {trigger_type: string; trigger_ref: string}>> {
  const out = new Map<string, {trigger_type: string; trigger_ref: string}>();
  if (!ids.length) return out;
  const {data, error} = await supabase
    .from("findings")
    .select("id, scans(trigger_type, trigger_ref)")
    .in("id", ids);
  if (error) {
    console.error("[findings] getFindingRefs failed:", error.message);
    return out;
  }
  type Row = {id: string; scans: {trigger_type: string; trigger_ref: string} | null};
  for (const row of (data ?? []) as unknown as Row[]) {
    if (row.scans) out.set(row.id, row.scans);
  }
  return out;
}

/** Canonical, unresolved, non-stale findings in these files from other scans of the repo. */
async function getDedupeCandidates(
  repoId: string,
  scanId: string,
  trigger: {trigger_type: string; trigger_ref: string},
  filePaths: string[],
): Promise<DedupeCandidate[]> {
  const {data, error} = await supabase
    .from("findings")
    .select("id, category, file_path, line_number, code_snippet, is_false_positive, scans!inner(trigger_type, trigger_ref)")
    .eq("repo_id", repoId)
    .in("file_path", filePaths)
    .is("duplicate_of", null)
    .eq("is_resolved", false)
    .eq("is_stale", false)
    .neq("scan_id", scanId);
  if (error) throw new Error(error.message);

  type Row = Omit<DedupeCandidate, "sameTrigger"> & {
    scans: {trigger_type: string; trigger_ref: string} | null;
  };
  return ((data ?? []) as unknown as Row[]).map(({scans, ...row}) => ({
    ...row,
    is_false_positive: !!row.is_false_positive,
    sameTrigger:
      scans?.trigger_type === trigger.trigger_type && scans?.trigger_ref === trigger.trigger_ref,
  }));
}

/** The PR's last scan with a result, and the commit it covered. */
export async function getLastPRScanResult(
  repoGithubId: number,
  prNumber: number,
): Promise<{findingsCount: number; commitSha: string | null} | null> {
  const {data: repo} = await supabase
    .from("repos")
    .select("id")
    .eq("github_id", repoGithubId)
    .maybeSingle();

  if (!repo) return null;

  const {data} = await supabase
    .from("scans")
    .select("findings_count, commit_sha")
    .eq("repo_id", (repo as {id: string}).id)
    .eq("trigger_type", "pull_request")
    .eq("trigger_ref", String(prNumber))
    .or(ANSWERED_SCAN)
    .order("created_at", {ascending: false})
    .limit(1)
    .maybeSingle();

  const row = data as {findings_count: number | null; commit_sha: string | null} | null;
  if (!row) return null;
  return {findingsCount: row.findings_count ?? 0, commitSha: row.commit_sha};
}

export async function getPreviousPRCommentId(
  repoId: string,
  prNumber: number,
): Promise<{commentId: number; /** Something the next result must overwrite. */ hadFindings: boolean} | null> {
  const {data} = await supabase
    .from("scans")
    .select("gh_comment_id, findings_count, status")
    .eq("repo_id", repoId)
    .eq("trigger_type", "pull_request")
    .eq("trigger_ref", String(prNumber))
    .not("gh_comment_id", "is", null)
    .order("created_at", {ascending: false})
    .limit(1)
    .single();
  const row = data as {
    gh_comment_id: number | null; findings_count: number | null; status: string;
  } | null;
  if (!row?.gh_comment_id) return null;
  // A skipped scan's comment says why nothing ran, so the next result must replace it.
  const hadFindings = (row.findings_count ?? 0) > 0 || row.status === "skipped";
  return {commentId: row.gh_comment_id, hadFindings};
}

export async function updateScanCommentId(
  scanId: string,
  commentId: number,
): Promise<void> {
  await supabase
    .from("scans")
    .update({gh_comment_id: commentId})
    .eq("id", scanId);
}

// Public stats

async function updatePublicStats(params: {
  findings: number;
  critical: number;
}): Promise<void> {
  const [existing, {data: scannedRepoRows}] = await Promise.all([
    getPublicStats(),
    supabase.from("scans").select("repo_id").eq("status", "complete"),
  ]);
  if (!existing) return;

  const scannedRepoCount = new Set(scannedRepoRows?.map((s: any) => s.repo_id) ?? []).size;

  const {error} = await supabase
    .from("public_stats")
    .update({
      total_scans: Number(existing.total_scans ?? 0) + 1,
      total_findings: Number(existing.total_findings ?? 0) + params.findings,
      critical_caught: Number(existing.critical_caught ?? 0) + params.critical,
      total_repos: Math.max(scannedRepoCount, Number(existing.total_repos ?? 0)),
      updated_at: new Date().toISOString(),
    })
    .eq("id", existing.id);

  if (error) throw new Error(`updatePublicStats: ${error.message}`);
}

// Only findings in files this scan examined may go stale: a `synchronize` scan sees just the
// incremental diff, so its silence about other files is not evidence of a fix.
async function markStaleFindings(
  scanId: string,
  examinedPaths: string[],
  stillOpen: string[],
): Promise<void> {
  if (!examinedPaths.length) return;

  const {data: scan} = await supabase
    .from("scans")
    .select("repo_id, trigger_ref, trigger_type")
    .eq("id", scanId)
    .single();

  if (!scan) return;

  const {data: prevScans} = await supabase
    .from("scans")
    .select("id")
    .eq("repo_id", (scan as {repo_id: string; trigger_ref: string; trigger_type: string}).repo_id)
    .eq("trigger_ref", (scan as {repo_id: string; trigger_ref: string; trigger_type: string}).trigger_ref)
    .eq("trigger_type", (scan as {repo_id: string; trigger_ref: string; trigger_type: string}).trigger_type)
    .or(ANSWERED_SCAN)
    .neq("id", scanId);

  if (!prevScans?.length) return;

  let retire = supabase
    .from("findings")
    .update({is_stale: true})
    .in("scan_id", prevScans.map((s) => (s as {id: string}).id))
    .in("file_path", examinedPaths)
    .eq("is_resolved", false)
    .eq("is_false_positive", false)
    .eq("is_stale", false);
  if (stillOpen.length) retire = retire.not("id", "in", `(${stillOpen.join(",")})`);
  const {data: retired} = await retire.select("id");

  const retiredIds = ((retired ?? []) as {id: string}[]).map((r) => r.id);
  if (retiredIds.length) await promoteDuplicates(retiredIds);
}

// A retired canonical hands its group to its oldest open duplicate, so an issue still present
// in another PR doesn't vanish from the dashboard along with it.
async function promoteDuplicates(retiredIds: string[]): Promise<void> {
  const {data} = await supabase
    .from("findings")
    .select("id, duplicate_of, is_resolved, is_false_positive, is_stale")
    .in("duplicate_of", retiredIds)
    .order("created_at", {ascending: true});

  type Row = {id: string; duplicate_of: string; is_resolved: boolean; is_false_positive: boolean; is_stale: boolean};
  const groups = new Map<string, Row[]>();
  for (const row of (data ?? []) as Row[]) {
    groups.set(row.duplicate_of, [...(groups.get(row.duplicate_of) ?? []), row]);
  }

  for (const [oldId, rows] of groups) {
    const heir = rows.find((r) => !r.is_resolved && !r.is_false_positive && !r.is_stale);
    if (!heir) continue;
    await supabase.from("findings").update({duplicate_of: null}).eq("id", heir.id);
    await supabase
      .from("findings")
      .update({duplicate_of: heir.id})
      .eq("duplicate_of", oldId);
  }
}

/**
 * Still-open findings from earlier scans of this PR, so a narrow incremental scan can't read as clean.
 * Throws on a read failure, so a comment edit never mistakes it for zero findings.
 */
export async function getOpenPRFindings(
  repoId: string,
  prNumber: number,
  excludeScanId?: string,
): Promise<Finding[]> {
  let scansQ = supabase
    .from("scans")
    .select("id")
    .eq("repo_id", repoId)
    .eq("trigger_type", "pull_request")
    .eq("trigger_ref", String(prNumber))
    .or(ANSWERED_SCAN);
  if (excludeScanId) scansQ = scansQ.neq("id", excludeScanId);
  const {data: priorScans, error: scansError} = await scansQ;
  if (scansError) throw new Error(`getOpenPRFindings: ${scansError.message}`);
  if (!priorScans?.length) return [];

  const {data, error} = await supabase
    .from("findings")
    .select("*")
    .in("scan_id", priorScans.map((s) => (s as {id: string}).id))
    .eq("is_resolved", false)
    .eq("is_false_positive", false)
    .eq("is_stale", false);

  if (error) throw new Error(`getOpenPRFindings: ${error.message}`);
  return (data ?? []) as Finding[];
}

async function getPublicStats(): Promise<PublicStatsRow | null> {
  const {data, error} = await supabase
    .from("public_stats")
    .select("*")
    .order("updated_at", {ascending: false})
    .limit(1)
    .single();

  if (error) {
    if (error.code === "PGRST116") return null;
    throw new Error(`getPublicStats: ${error.message}`);
  }

  return data as PublicStatsRow;
}

// Security sweep

export async function saveSweepScan(
  repoId: string,
  branch: string,
): Promise<ScanRow> {
  await supabase.from("repos").update({is_active: true}).eq("id", repoId);

  const {data, error} = await supabase
    .from("scans")
    .insert({
      repo_id: repoId,
      trigger_type: "security_sweep",
      trigger_ref: branch,
      commit_sha: `sweep-${Date.now()}`,
      author: null,
      files_changed: 0,
      lines_added: 0,
      status: "pending",
    })
    .select()
    .single();

  if (error) throw new Error(`saveSweepScan: ${error.message}`);
  return data as ScanRow;
}

// Atomically claims the one-time sweep trial; false if already used.
export async function tryClaimSweepTrial(orgId: string): Promise<boolean> {
  const {data, error} = await supabase
    .from("orgs")
    .update({sweep_trials_used: 1})
    .eq("id", orgId)
    .eq("sweep_trials_used", 0)
    .select("id");
  if (error) {
    console.error(
      "[db] tryClaimSweepTrial error — sweep requests will be BLOCKED for non-pro orgs until resolved:",
      error.message,
    );
    return false;
  }
  return !!((data as Array<{id: string}> | null)?.length);
}

export async function refundSweepTrial(orgId: string): Promise<void> {
  await supabase
    .from("orgs")
    .update({sweep_trials_used: 0})
    .eq("id", orgId);
}

// Paid plans pass their stored sweep_month so the counter resets only on the Paddle
// renewal webhook, never on a calendar boundary.
export async function tryClaimMonthlySweep(
  orgId: string,
  sweepLimit: number,
  plan: string = "free",
  storedSweepMonth: string | null = null,
  hasPaddleSubscription: boolean = false,
): Promise<boolean> {
  const effectiveMonth = effectiveQuotaPeriod({
    plan,
    anchor: storedSweepMonth,
    hasPaddleSubscription,
  });
  const {data, error} = await supabase.rpc("try_claim_sweep", {
    p_org_id: orgId,
    p_month: effectiveMonth,
    p_limit: sweepLimit,
  });
  if (error) {
    console.error(
      "[db] tryClaimMonthlySweep rpc error — sweep BLOCKED (fail-closed):",
      error.message,
    );
    return false;
  }
  return !!data;
}

export async function refundMonthlySweep(orgId: string): Promise<void> {
  const {error} = await supabase.rpc("refund_sweep", {p_org_id: orgId});
  if (error) {
    console.error("[db] refundMonthlySweep rpc error:", error.message);
  }
}

// Billing helpers

export async function getOrgByRepoId(
  repoId: string,
): Promise<OrgWithUsage | null> {
  const {data, error} = await supabase
    .from("repos")
    .select(
      "org_id, orgs(id, plan, scan_count_month, scan_month, bonus_scans, bonus_scans_month, monthly_scan_limit, sweep_trials_used, sweep_count_month, sweep_month, subscription_status, paddle_subscription_id)",
    )
    .eq("id", repoId)
    .single();

  if (error || !data) return null;
  return (data as unknown as {orgs: OrgWithUsage | null}).orgs ?? null;
}

export async function getRepoRow(
  repoId: string,
): Promise<{github_id: number; full_name: string; org_id: string | null; is_private: boolean} | null> {
  const {data} = await supabase
    .from("repos")
    .select("github_id, full_name, org_id, is_private")
    .eq("id", repoId)
    .single();
  return data as {github_id: number; full_name: string; org_id: string | null; is_private: boolean} | null;
}

// Prevents IDOR (repoId from org A + installationId from org B) and guards against a
// stale installation_id on the repos row by cross-checking the installations table.
export async function verifyRepoInstallation(
  repoId: string,
  installationId: number,
): Promise<boolean> {
  const {data: repoData} = await supabase
    .from("repos")
    .select("id, org_id")
    .eq("id", repoId)
    .eq("installation_id", installationId)
    .single();

  if (!repoData) return false;

  const {data: installData} = await supabase
    .from("installations")
    .select("org_id")
    .eq("github_install_id", installationId)
    .single();

  if (!installData?.org_id) return false;
  return installData.org_id === (repoData as {id: string; org_id: string | null}).org_id;
}

// Repo security context

export interface CachedSecurityContext {
  context: string;
  updatedAt: string | null;
}

export async function getRepoSecurityContext(repoId: string): Promise<CachedSecurityContext | null> {
  const {data} = await supabase
    .from("repos")
    .select("security_context, security_context_updated_at")
    .eq("id", repoId)
    .single();
  const row = data as {security_context: string | null; security_context_updated_at: string | null} | null;
  if (!row?.security_context) return null;
  return {context: row.security_context, updatedAt: row.security_context_updated_at};
}

export async function saveRepoSecurityContext(repoId: string, context: string): Promise<void> {
  await supabase
    .from("repos")
    .update({security_context: context, security_context_updated_at: new Date().toISOString()})
    .eq("id", repoId);
}

/** Categories dismissed as false positives 2+ times in this repo (learned suppression rules). */
export async function getFalsePositivePatterns(
  repoId: string,
): Promise<{category: string; count: number}[]> {
  const {data} = await supabase
    .from("findings")
    .select("category")
    .eq("repo_id", repoId)
    .eq("is_false_positive", true);

  if (!data?.length) return [];

  const counts: Record<string, number> = {};
  for (const row of data as {category: string}[]) {
    counts[row.category] = (counts[row.category] ?? 0) + 1;
  }

  return Object.entries(counts)
    .filter(([, count]) => count >= 2)
    .map(([category, count]) => ({category, count}));
}

/** Quota-claim idempotency marker, so a Bull retry never consumes a second slot. */
export async function scanQuotaAlreadyClaimed(scanId: string): Promise<boolean> {
  const {data, error} = await supabase
    .from("scans")
    .select("quota_claimed")
    .eq("id", scanId)
    .single();
  if (error) {
    // Unknown state: treat as unclaimed.
    console.error("[db] scanQuotaAlreadyClaimed failed:", error.message);
    return false;
  }
  return !!data?.quota_claimed;
}

export async function markScanQuotaClaimed(scanId: string): Promise<void> {
  const {error} = await supabase
    .from("scans")
    .update({quota_claimed: true})
    .eq("id", scanId);
  if (error) console.error("[db] markScanQuotaClaimed failed:", error.message);
}

// Stranded scan recovery: rows left 'pending' by a dropped job or dead worker (see lib/reaper.ts).

export interface StrandedScanRow {
  id: string;
  repo_id: string;
  created_at: string;
  /** Null until the worker picks the job up. */
  started_at: string | null;
  quota_claimed: boolean | null;
  credit_refunded: boolean | null;
  /** 'pull_request' | 'push_main' | 'push_branch' */
  trigger_type: string;
  /** The PR number, as a string, when trigger_type is 'pull_request'. */
  trigger_ref: string;
  commit_sha: string;
  repos: {full_name: string; installation_id: number | null} | null;
}

// commit_sha/trigger_*/installation_id are for the check run the reaper closes out.
const STRANDED_COLUMNS =
  "id, repo_id, created_at, started_at, quota_claimed, credit_refunded, " +
  "trigger_type, trigger_ref, commit_sha, repos!scans_repo_id_fkey(full_name, installation_id)";

// Never-started scans are judged by queue age (must exceed any plausible backlog wait);
// started scans by run age of the current attempt. The two sets are disjoint.
export async function getStrandedScans(
  queueCutoffIso: string,
  runCutoffIso: string,
  limit: number,
): Promise<StrandedScanRow[]> {
  const [neverStarted, stalledMidRun] = await Promise.all([
    supabase
      .from("scans")
      .select(STRANDED_COLUMNS)
      .eq("status", "pending")
      .is("started_at", null)
      .lt("created_at", queueCutoffIso)
      .order("created_at", {ascending: true})
      .limit(limit),
    supabase
      .from("scans")
      .select(STRANDED_COLUMNS)
      .eq("status", "pending")
      .not("started_at", "is", null)
      .lt("started_at", runCutoffIso)
      .order("started_at", {ascending: true})
      .limit(limit),
  ]);

  if (neverStarted.error) {
    console.error("[db] getStrandedScans (never started) failed:", neverStarted.error.message);
  }
  if (stalledMidRun.error) {
    console.error("[db] getStrandedScans (stalled mid-run) failed:", stalledMidRun.error.message);
  }

  const rows = [
    ...((neverStarted.data ?? []) as unknown as StrandedScanRow[]),
    ...((stalledMidRun.data ?? []) as unknown as StrandedScanRow[]),
  ];

  // Re-cap: each query applied `limit` independently, so the union can be up to 2x.
  return rows
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .slice(0, limit);
}

// Stamps this attempt's start (re-stamped per retry). Returns false for a reaped scan,
// so the worker abandons it before spending any tokens.
export async function markScanStarted(scanId: string): Promise<boolean> {
  const {data, error} = await supabase
    .from("scans")
    .update({started_at: new Date().toISOString()})
    .eq("id", scanId)
    .is("reaped_at", null)
    .select("id");

  if (error) {
    // Fail open: worst case the reaper judges this row by queue age.
    console.error("[db] markScanStarted failed:", error.message);
    return true;
  }
  return (data?.length ?? 0) > 0;
}

/** Quota bookkeeping flags, read together so a retry can't double-refund. */
export async function getScanRefundState(
  scanId: string,
): Promise<{quotaClaimed: boolean; creditRefunded: boolean}> {
  const {data, error} = await supabase
    .from("scans")
    .select("quota_claimed, credit_refunded")
    .eq("id", scanId)
    .single();

  if (error) {
    // Unknown state: report "already refunded". A missed refund is recoverable; a double refund isn't.
    console.error("[db] getScanRefundState failed:", error.message);
    return {quotaClaimed: false, creditRefunded: true};
  }
  return {
    quotaClaimed: !!data?.quota_claimed,
    creditRefunded: !!data?.credit_refunded,
  };
}

// The status='pending' filter makes this an atomic claim: only one reaper (or the worker)
// wins, so the credit is refunded exactly once. False when someone else got there first.
export async function claimStrandedScan(
  scanId: string,
  errorDetail: string,
): Promise<boolean> {
  const {data, error} = await supabase
    .from("scans")
    .update({
      status: "failed",
      failure_reason: "pipeline_error",
      error_detail: errorDetail.slice(0, 2000),
      // Tombstone: updateScanStatus refuses to write once set.
      reaped_at: new Date().toISOString(),
      findings_count: 0,
      critical_count: 0,
      high_count: 0,
      medium_count: 0,
      low_count: 0,
    })
    .eq("id", scanId)
    .eq("status", "pending")
    .select("id");

  if (error) {
    console.error("[db] claimStrandedScan failed:", error.message);
    return false;
  }
  return (data?.length ?? 0) > 0;
}

export async function markScanCreditRefunded(scanId: string): Promise<void> {
  const {error} = await supabase
    .from("scans")
    .update({credit_refunded: true})
    .eq("id", scanId);
  if (error) console.error("[db] markScanCreditRefunded failed:", error.message);
}

// Paid plans pass their stored scan_month so the counter resets only on the Paddle renewal webhook.
export async function tryClaimScan(
  orgId: string,
  scanLimit: number,
  plan: string = "free",
  storedScanMonth: string | null = null,
  hasPaddleSubscription: boolean = false,
): Promise<boolean> {
  const effectiveMonth = effectiveQuotaPeriod({
    plan,
    anchor: storedScanMonth,
    hasPaddleSubscription,
  });
  const {data, error} = await supabase.rpc("try_claim_scan", {
    p_org_id: orgId,
    p_month: effectiveMonth,
    p_limit: scanLimit,
  });
  if (error) {
    // Fail closed: a broken quota mechanism must block scans, not grant unlimited access.
    console.error(
      "[db] tryClaimScan rpc error — quota enforcement BLOCKED (fail-closed). Ensure the try_claim_scan function exists in your Supabase project:",
      error.message,
    );
    return false;
  }
  return !!data;
}

// effectiveMonth must match tryClaimScan's so the refund lands in the claim's billing month.
export async function refundScanSlot(
  orgId: string,
  plan: string = "free",
  storedScanMonth: string | null = null,
  hasPaddleSubscription: boolean = false,
): Promise<void> {
  const effectiveMonth = effectiveQuotaPeriod({
    plan,
    anchor: storedScanMonth,
    hasPaddleSubscription,
  });
  const {error} = await supabase.rpc("refund_scan", {
    p_org_id: orgId,
    p_month: effectiveMonth,
  });
  if (error) console.error("[db] refundScanSlot rpc error:", error.message);
}

// Eval runs

export async function createEvalRun(params: {
  label: string | null;
  provider: string;
  model: string;
  verifierEnabled: boolean;
  structuredMode: string | null;
  fixturesTotal: number;
}): Promise<string> {
  const {data, error} = await supabase
    .from("eval_runs")
    .insert({
      status: "running",
      label: params.label,
      provider: params.provider,
      model: params.model,
      verifier_enabled: params.verifierEnabled,
      structured_mode: params.structuredMode,
      fixtures_total: params.fixturesTotal,
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`Failed to create eval run: ${error?.message ?? "no row"}`);
  }
  return data.id as string;
}

// Upsert so a re-run overwrites rather than double-counts; errors are logged, not thrown.
export async function saveEvalCase(
  runId: string,
  c: {
    fixtureId: string;
    fixtureName: string;
    isClean: boolean;
    expected: number;
    detected: number;
    extras: number;
    durationMs: number;
    error: string | null;
    findings: {category: string; file: string; severity: string}[];
    misses: string[];
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
  },
  fixturesDone: number,
): Promise<void> {
  const {error} = await supabase.from("eval_run_cases").upsert(
    {
      run_id: runId,
      fixture_id: c.fixtureId,
      fixture_name: c.fixtureName,
      is_clean: c.isClean,
      expected: c.expected,
      detected: c.detected,
      extras: c.extras,
      duration_ms: c.durationMs,
      error: c.error,
      findings: c.findings,
      misses: c.misses,
      tokens_in: c.tokensIn,
      tokens_out: c.tokensOut,
      cached_tokens: c.cachedTokens,
    },
    {onConflict: "run_id,fixture_id"},
  );

  if (error) console.error("[eval] saveEvalCase failed:", error.message);

  const {error: progressError} = await supabase
    .from("eval_runs")
    .update({fixtures_done: fixturesDone})
    .eq("id", runId);

  if (progressError) {
    console.error("[eval] progress update failed:", progressError.message);
  }
}

export async function completeEvalRun(
  runId: string,
  totals: {
    expectedTotal: number;
    detected: number;
    cleanFPs: number;
    extras: number;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    durationMs: number;
  },
): Promise<void> {
  const {error} = await supabase
    .from("eval_runs")
    .update({
      status: "completed",
      expected_total: totals.expectedTotal,
      detected: totals.detected,
      clean_fps: totals.cleanFPs,
      extras: totals.extras,
      tokens_in: totals.tokensIn,
      tokens_out: totals.tokensOut,
      cached_tokens: totals.cachedTokens,
      duration_ms: totals.durationMs,
      completed_at: new Date().toISOString(),
    })
    .eq("id", runId);

  if (error) console.error("[eval] completeEvalRun failed:", error.message);
}

/** Only for a sweep that dies; per-fixture errors are recorded on the case. */
export async function failEvalRun(runId: string, message: string): Promise<void> {
  const {error} = await supabase
    .from("eval_runs")
    .update({
      status: "failed",
      error: message.slice(0, 2000),
      completed_at: new Date().toISOString(),
    })
    .eq("id", runId);

  if (error) console.error("[eval] failEvalRun failed:", error.message);
}

/** Two concurrent evals would contend for the same rate limit and skew both. */
export async function evalRunInFlight(): Promise<boolean> {
  const {data, error} = await supabase
    .from("eval_runs")
    .select("id")
    .eq("status", "running")
    // A run that outlived a deploy is stranded, not in flight.
    .gt("created_at", new Date(Date.now() - 30 * 60 * 1000).toISOString())
    .limit(1);

  if (error) {
    console.error("[eval] evalRunInFlight check failed:", error.message);
    return false;
  }
  return (data ?? []).length > 0;
}

export interface QuotaAlertTarget {
  slackWebhook: string | null;
  emails: string[];
}

/** Bought scans the org can still use. 0 on error: only used for the number we show. */
export async function packScansLeft(orgId: string): Promise<number> {
  const {data, error} = await supabase
    .from("scan_packs")
    .select("scans_left")
    .eq("org_id", orgId)
    .is("refunded_at", null)
    .gt("expires_at", new Date().toISOString())
    .gt("scans_left", 0);
  if (error) {
    console.error("[db] packScansLeft failed:", error.message);
    return 0;
  }
  return ((data ?? []) as {scans_left: number}[]).reduce((sum, p) => sum + p.scans_left, 0);
}

export interface EndedPlanOrg {
  id: string;
  login: string;
  plan: string;
  plan_ends_at: string;
}

/** Orgs whose given plan has reached its end date. Never one that Paddle bills. */
export async function getEndedPlanOrgs(): Promise<EndedPlanOrg[]> {
  const {data, error} = await supabase
    .from("orgs")
    .select("id, login, plan, plan_ends_at")
    .lte("plan_ends_at", new Date().toISOString())
    .is("paddle_subscription_id", null);
  if (error) throw new Error(`getEndedPlanOrgs: ${error.message}`);
  return (data ?? []) as EndedPlanOrg[];
}

/** Back to Free, unless the org subscribed or got a new end date since it was read. */
export async function endGivenPlan(org: EndedPlanOrg): Promise<boolean> {
  const {data, error} = await supabase
    .from("orgs")
    .update({plan: "free", subscription_status: "inactive", plan_ends_at: null, monthly_scan_limit: null})
    .eq("id", org.id)
    .eq("plan_ends_at", org.plan_ends_at)
    .is("paddle_subscription_id", null)
    .select("id");
  if (error) throw new Error(`endGivenPlan: ${error.message}`);
  return (data ?? []).length > 0;
}

export interface ProtectedRepoRow {
  full_name: string;
  installation_id: number;
  default_branch: string | null;
  protected_branches: ProtectedBranches | null;
}

export async function getProtectedRepos(orgId: string): Promise<ProtectedRepoRow[]> {
  const {data, error} = await supabase
    .from("repos")
    .select("full_name, installation_id, default_branch, protected_branches")
    .eq("org_id", orgId)
    .is("removed_at", null)
    .not("installation_id", "is", null);
  if (error) throw new Error(`getProtectedRepos: ${error.message}`);
  return (data ?? []) as ProtectedRepoRow[];
}

/** The warning level newly reached, or null. Marks it as sent, so each level goes out once per period. */
export async function claimQuotaAlert(
  orgId: string,
  scanLimit: number,
): Promise<{level: number; used: number; total: number} | null> {
  const {data, error} = await supabase.rpc("claim_quota_alert", {p_org_id: orgId, p_limit: scanLimit});
  if (error) throw new Error(`claim_quota_alert: ${error.message}`);
  return (data as {level: number; used: number; total: number}[] | null)?.[0] ?? null;
}

/** The org's Slack webhook, if set, plus the alert email and every owner's inbox. */
export async function getQuotaAlertTarget(orgId: string): Promise<QuotaAlertTarget> {
  const {data: org} = await supabase
    .from("orgs")
    .select("alert_slack_webhook, alert_email")
    .eq("id", orgId)
    .single();
  const slackWebhook = (org?.alert_slack_webhook as string | null) || null;
  const alertEmail = (org?.alert_email as string | null) || null;
  return {slackWebhook, emails: uniqueEmails([alertEmail, ...(await getOwnerEmails(orgId))])};
}

function uniqueEmails(emails: (string | null)[]): string[] {
  const seen = new Map<string, string>();
  for (const email of emails) {
    const clean = email?.trim();
    if (clean && !seen.has(clean.toLowerCase())) seen.set(clean.toLowerCase(), clean);
  }
  return [...seen.values()];
}

// Owners who have never signed in have no users row, so they can't be reached.
async function getOwnerEmails(orgId: string): Promise<string[]> {
  // users.org_id is the personal account, so a GitHub organization's owners are in org_members.
  const [direct, members] = await Promise.all([
    supabase.from("users").select("email").eq("org_id", orgId).eq("role", "owner").not("email", "is", null),
    supabase.from("org_members").select("github_id").eq("org_id", orgId).eq("role", "owner"),
  ]);
  const ids = (members.data ?? []).map((m) => m.github_id as number);
  const viaMembers = ids.length
    ? await supabase.from("users").select("email").in("github_id", ids).not("email", "is", null)
    : {data: []};
  return [...(direct.data ?? []), ...(viaMembers.data ?? [])].map((u) => u.email as string);
}
