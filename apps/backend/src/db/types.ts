export type OrgPlan = "free" | "starter" | "pro";
export type ScanStatus = "pending" | "complete" | "failed";

export interface OrgRow {
  id: string;
  github_id: number;
  login: string;
  avatar_url: string | null;
  plan: OrgPlan;
  scan_count_month: number | null;
  scan_month: string | null;
  sweep_trials_used: number;
  paddle_customer_id: string | null;
  paddle_subscription_id: string | null;
  subscription_status: string | null;
}

export interface RepoRow {
  id: string;
  github_id: number;
  full_name: string;
  org_id: string | null;
  installation_id: number | null;
  is_private: boolean;
  is_active: boolean;
  security_context: string | null;
  security_context_updated_at: string | null;
}

export interface ScanRow {
  id: string;
  repo_id: string;
  trigger_type: string;
  trigger_ref: string;
  commit_sha: string;
  author: string | null;
  files_changed: number;
  lines_added: number;
  status: ScanStatus;
  findings_count?: number;
  critical_count?: number;
  high_count?: number;
  medium_count?: number;
  low_count?: number;
  duration_ms?: number;
  gh_comment_id?: number | null;
  created_at?: string;
}

export interface AlertConfigRow {
  id: string;
  repo_id: string;
  min_severity: string;
  slack_webhook: string | null;
  email: string | null;
}

export interface PublicStatsRow {
  id: string;
  total_scans: number;
  total_findings: number;
  total_repos: number;
  critical_caught: number;
  updated_at: string;
}

export interface OrgSummary {
  id: string;
  plan: OrgPlan;
  subscription_status: string | null;
}

export interface OrgWithUsage extends OrgSummary {
  scan_count_month: number | null;
  scan_month: string | null;
  // Scans given by an admin; they count only while bonus_scans_month is the current period.
  bonus_scans: number | null;
  bonus_scans_month: string | null;
  // Set by an admin; replaces the plan's own limit while the org is on a paid plan.
  monthly_scan_limit: number | null;
  sweep_trials_used: number;
  sweep_count_month: number | null;
  sweep_month: string | null;
  // Distinguishes a real subscription (Paddle renewal resets counters) from a hand-granted plan.
  paddle_subscription_id: string | null;
}
