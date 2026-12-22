import {getHookPayload, getPullRequestPayload, listHookDeliveries, type HookDelivery} from "../lib/github";
import {processDelivery} from "./router";

// A host's firewall can refuse a webhook because the PR text looks like an attack. GitHub doesn't
// retry, and a redelivery is refused too, so failed ones are read back from GitHub's own log.

const MINUTE = 60_000;
const INTERVAL_MS = MINUTE;
// Deliveries show up in the log a little late, so each pass re-reads the last few minutes.
const OVERLAP_MS = 10 * MINUTE;
// How old a missed event may be; GitHub's log goes back three days.
// Install events are left out: a stale one could undo a newer one.
const MAX_AGE_MS: Record<string, number> = {pull_request: 3 * 24 * 60 * MINUTE, issue_comment: 60 * MINUTE};

// A failed one is tried again each pass, even after the log has moved on.
const MAX_TRIES = 10;

let readUntil = 0;
const failed = new Map<string, {delivery: HookDelivery; tries: number}>();

function wasMissed(d: HookDelivery, now: number): boolean {
  const delivered = d.status_code >= 200 && d.status_code < 300;
  const maxAge = MAX_AGE_MS[d.event];
  // 401 is our own refusal: the signature didn't match.
  if (delivered || d.status_code === 401 || !maxAge || d.action === "closed") return false;
  return now - Date.parse(d.delivered_at) <= maxAge;
}

/** The event's payload with the PR as it is now, or null once it no longer matters. */
async function currentPayload(d: HookDelivery): Promise<Record<string, unknown> | null> {
  const payload = await getHookPayload(d.id);
  if (d.event !== "pull_request") return payload;

  const sent = payload.pull_request as {number: number; head: {sha: string}};
  const repo = payload.repository as {full_name: string};
  const installation = payload.installation as {id: number} | undefined;
  if (!installation) return null;

  const current = await getPullRequestPayload(repo.full_name, sent.number, installation.id);
  if (current.state !== "open" || (current.head as {sha: string}).sha !== sent.head.sha) return null;
  return {...payload, pull_request: current};
}

/** Handles the webhooks that never reached us. Returns how many. */
export async function recoverMissedDeliveries(now = Date.now()): Promise<number> {
  const since = Math.max(readUntil - OVERLAP_MS, now - Math.max(...Object.values(MAX_AGE_MS)));
  const missed: HookDelivery[] = [];

  let cursor: string | undefined;
  do {
    const {deliveries, next} = await listHookDeliveries(cursor);
    const recent = deliveries.filter((d) => Date.parse(d.delivered_at) >= since);
    missed.push(...recent.filter((d) => wasMissed(d, now)));
    cursor = recent.length === deliveries.length ? next : undefined;
  } while (cursor);

  const found = new Set(missed.map((d) => d.guid));
  const retries = [...failed.values()].map((f) => f.delivery).filter((d) => !found.has(d.guid));

  let recovered = 0;
  // Oldest first, the order GitHub sent them in.
  for (const d of [...retries, ...missed.reverse()]) {
    const tries = failed.get(d.guid)?.tries ?? 0;
    if (tries >= MAX_TRIES) continue;
    const result = await processDelivery(d.event, d.guid, () => currentPayload(d));
    if (result === "failed") failed.set(d.guid, {delivery: d, tries: tries + 1});
    else failed.delete(d.guid);
    if (result === "handled") {
      recovered++;
      console.warn(`[recovery] Handled missed ${d.event} ${d.guid} (GitHub got ${d.status_code})`);
    }
  }
  readUntil = now;
  return recovered;
}

/** Every minute. Disable with WEBHOOK_RECOVERY=off. */
export function startDeliveryRecovery(): NodeJS.Timeout | null {
  if (process.env.WEBHOOK_RECOVERY === "off") {
    console.log("[recovery] Disabled via WEBHOOK_RECOVERY=off");
    return null;
  }

  let running = false;
  const pass = (): void => {
    if (running) return;
    running = true;
    recoverMissedDeliveries()
      .catch((err: Error) => console.error("[recovery] pass failed:", err.message))
      .finally(() => {
        running = false;
      });
  };
  pass();
  const timer = setInterval(pass, INTERVAL_MS);
  timer.unref();
  return timer;
}
