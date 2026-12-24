// Repo, branch and file names are chosen by whoever opens a pull request, so they must arrive as plain text.
const HTML: Record<string, string> = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML[c]);
}

/** Slack wants only these three escaped. `<...>` is how links and @channel pings are written. */
export function escapeSlack(value: string): string {
  return value.replace(/[&<>]/g, (c) => HTML[c]);
}

/** Inline code. A backtick can't be escaped in Slack, and would end the code early. */
export function slackCode(value: string): string {
  return `\`${escapeSlack(value).replace(/`/g, "'")}\``;
}
