import {isTestScaffolding} from "../../../../packages/scanner-contract/scanner-rules";

const LOW_RISK_FILE_PATTERNS = [
  /\.(md|mdx|txt|rst|adoc)$/i,
  /\.(css|scss|less|styl)$/i,
  /\.(svg|png|jpe?g|gif|ico|webp|woff2?)$/i,
];

const words = (list: string) => new RegExp(`-(${list})-`);

const SENSITIVE = words(
  "auth|authn|authz|oauth2?|nextauth|sso|saml|authentication|authorization|login|logout|" +
  "sign-?in|sign-?up|sign-?out|register|session|sessions|passport|passwords?|credentials?|jwt|csrf|cors|" +
  "permissions?|roles?|rbac|acl|rls|policy|policies|guards?|middlewares?|admin|" +
  "secrets?|crypto|encrypt|encryption|decrypt|env|webhooks?|uploads?|" +
  "payments?|billing|checkout|invoices?|payouts?|refunds?|wallets?|stripe|paddle|paypal|paystack",
);

const SERVER_SIDE = words(
  "api|apis|routes?|routers?|controllers?|handlers?|server|servers|backend|functions|actions|graphql|resolvers?|" +
  "db|database|sql|queries|query|migrations?|schemas?|models?|repository|repositories|prisma|supabase",
);

/** "src/authMiddleware.ts" becomes "-src-auth-middleware-ts-", so "author" never matches "auth". */
function toWords(path: string): string {
  const split = path.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2");
  return `-${split.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-`;
}

/** Docs, styles and images. Config is deliberately not here: it is a prime home for secrets. */
export function isLowRisk(path: string): boolean {
  return LOW_RISK_FILE_PATTERNS.some((p) => p.test(path));
}

const TEST_FILE = /\.(test|spec)\.[a-z]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$/i;
const SCREEN = /\.(tsx|jsx|vue|svelte|html?)$/i;

/** What to read first when a change is too big to read whole. Lower is read sooner. */
export function readingRank(path: string): number {
  if (isLowRisk(path)) return 5;
  if (TEST_FILE.test(path) || isTestScaffolding(path)) return 4;
  const name = toWords(path);
  // Server code before screens, or a folder of admin pages crowds out the sign-in code itself.
  if (SCREEN.test(path)) return SENSITIVE.test(name) ? 2 : 3;
  if (SENSITIVE.test(name)) return 0;
  return SERVER_SIDE.test(name) ? 1 : 3;
}
