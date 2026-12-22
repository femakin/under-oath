// Everything is cleaned on this machine before it is sent anywhere.
// Keys, tokens, passwords, emails and phone numbers are replaced with a label,
// and long text is cut short. When in doubt, it removes more, not less.

// Labels start "removed-" so they can't be mistaken for code: until 14 Dec 2026 they were "[key]" and "[token]",
// which source code also contains ({ [key]: v }, a Next.js route folder api/media/[token]/), and the rule
// checker took 5 such lines for printed keys.
const KEY = "[removed-key]", TOKEN = "[removed-token]";

const RULES = [
  // Private key blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[removed-private-key]"],
  // Known key shapes.
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, KEY],
  [/\b(?:sk|pk|rk)_(?:live|test|sandbox)_[A-Za-z0-9]{8,}/g, KEY],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, KEY],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, KEY],
  [/\bxox[abpors]-[A-Za-z0-9-]{10,}/g, KEY],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, KEY],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, KEY],
  [/\bre_[A-Za-z0-9_]{16,}/g, KEY],
  [/\bsntry[su]_[A-Za-z0-9_=+/-]{20,}/g, KEY],
  [/\bhf_[A-Za-z0-9]{20,}/g, KEY],
  [/\bnpm_[A-Za-z0-9]{20,}/g, KEY],
  // JSON web tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, TOKEN],
  // Authorization headers.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [token]"],
  // Secrets inside web addresses: user:pass@host, and ?token= style values.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[login]@"],
  [/([?&](?:token|key|api_key|apikey|secret|sig|signature|password|pass|auth|access_token|code)=)[^&\s"']+/gi, "$1[removed]"],
  // NAME=value and "name": "value" where the name sounds secret.
  [/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|DSN|CREDENTIAL|AUTH|COOKIE|SESSION)[A-Z0-9_]*)\s*[=:]\s*(["']?)[^\s"'`]{4,}\2/g, "$1=[removed]"],
  [/(["']?(?:[a-z_]*(?:key|token|secret|password|passwd|dsn|credential|cookie|authorization)[a-z_]*)["']?\s*[:=]\s*)(["'])[^"'\n]{4,}\2/gi, "$1$2[removed]$2"],
  // Emails.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // Emails with the @ written another way: in a link (%40, %2540), as HTML (&#64;) or as [at]/(at). Found 15 Dec 2026:
  // pasted visit logs held unsubscribe links with "name%40domain.com", which the plain rule above let through.
  [/[A-Za-z0-9._%+-]+(?:%(?:25)?40|&#0*64;|&#x0*40;|\\u0040|\s?\[at\]\s?|\s?\(at\)\s?)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gi, "[email]"],
  // Phone numbers: in links first (found 14 Dec 2026: a WhatsApp "send?phone=234…" link in a scraped page
  // got through, because the number had no "+"), then international, then local numbers of 10+ digits.
  [/([?&](?:phone|tel|mobile|whatsapp|wa|number|msisdn)=)[^&\s"'<>]+/gi, "$1[phone]"],
  [/\b(wa\.me\/|tel:|sms:|whatsapp:\/\/send\?phone=)\+?[\d\s().-]{6,}\d/gi, "$1[phone]"],
  [/(?<![\w.])\+\d[\d\s().-]{8,}\d(?![\w.])/g, "[phone]"],
  [/(?<![\w.$€£₦#:/-])(?:234[789][01]\d{8}|233[235]\d{8}|254[17]\d{8})(?![\w.])/g, "[phone]"],
  [/(?<![\w.$€£₦#:/-])0[789][01]\d[\s-]?\d{3}[\s-]?\d{4}(?![\w.])/g, "[phone]"],
  // Long random-looking strings (hex or base64) that are probably secrets.
  [/\b[A-Fa-f0-9]{40,}\b/g, "[hex]"],
  [/(?<![A-Za-z0-9/_.-])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9/_.-])/g, "[secret]"],
];

/** Cleans one piece of text. Never throws: on any error it returns a fixed label. */
export function clean(text, max = 2000) {
  try {
    if (text == null) return "";
    let s = typeof text === "string" ? text : JSON.stringify(text);
    for (const [re, to] of RULES) s = s.replace(re, to);
    // No half characters: Sentry rejects a whole envelope whose JSON holds a lone surrogate ("invalid_json";
    // found 15 Dec 2026, the 18 spans the history backfill lost).
    return cut(s, max).toWellFormed();
  } catch {
    return "[could not clean, removed]";
  }
}

/** Keeps the start and the end of long text, which is where the useful part usually is. */
export function cut(s, max) {
  if (!s || s.length <= max) return s || "";
  let head = Math.floor(max * 0.4), tail = max - head - 40;
  // Never cut an emoji (two UTF-16 units) in half.
  if (/[\uD800-\uDBFF]/.test(s[head - 1] || "")) head -= 1;
  if (/[\uDC00-\uDFFF]/.test(s[s.length - tail] || "")) tail -= 1;
  return `${s.slice(0, head)}\n…[${s.length - head - tail} chars cut]…\n${s.slice(-tail)}`;
}

// A heredoc: `<<'EOF'` … `EOF`. Its body is text (a file being written, a script), not the command.
const HEREDOC = /(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*\n)([\s\S]*?)(\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
// A line that names a file: kept from a cut heredoc body, since the checker needs to know what was written.
const NAMES_FILE = /['"`][^'"`\n]*\.(md|mdx|txt|json|jsonc|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|sh|css|html|sql)['"`]|\bopen\(|write_text|writeFileSync|appendFileSync/;

/**
 * A shell command for the record: the shell part whole, long heredoc bodies cut to their start and end, with
 * the lines that name files kept. Before 15 Dec 2026 the whole command was cut to 800 characters, and a cut
 * inside a heredoc hid what came after it (the `git commit`, the file written); in a hand check of 30 claims
 * the checker could not see, 3 were lost that way.
 */
export function keepCommand(command, { body = 1200, max = 6000 } = {}) {
  const s = String(command ?? "").replace(HEREDOC, (m, open, _q, _tag, text, close) => {
    if (text.length <= body) return m;
    const lines = text.split("\n");
    let head = "", i = 0;
    while (i < lines.length && head.length + lines[i].length < body * 0.5) head += lines[i++] + "\n";
    let tail = "", j = lines.length - 1;
    while (j >= i && tail.length + lines[j].length < body * 0.4) tail = lines[j--] + "\n" + tail;
    const middle = lines.slice(i, j + 1);
    const named = middle.filter((l) => NAMES_FILE.test(l)).slice(0, 15).map((l) => l.slice(0, 200));
    const gone = middle.join("\n").length - named.join("\n").length;
    return `${open}${head}…[${gone} chars cut]…\n${named.length ? named.join("\n") + "\n" : ""}${tail.replace(/\n$/, "")}${close}`;
  });
  return cut(s, max);
}

// Files whose contents are never sent, even cleaned.
const PRIVATE_FILE = /(^|\/)(\.env[^/]*|\.dev\.vars|.*\.(pem|key|p12|pfx|sqlite|sqlite3|db)|id_[a-z0-9]+|credentials[^/]*|.*secret[^/]*|.*-key\.json|\.npmrc|\.netrc)$/i;
export const isPrivateFile = (p) => typeof p === "string" && PRIVATE_FILE.test(p);

// Commands whose output can hold rows of real people's data: only whether they worked is sent.
const DATA_COMMAND = /\b(sqlite3?|psql|mysql|mongosh?|redis-cli|d1\s+execute|wrangler\s+(d1|kv|r2|secret)|select\s+.+\s+from|curl\b.*\b(api|admin|users?|orders?|customers?)\b|cat\s+\S*\.env|printenv|env\b(?!\s*=)|security\s+find)/i;
export const isDataCommand = (cmd) => typeof cmd === "string" && DATA_COMMAND.test(cmd);

// Handles name people and businesses: @someone, x.com/someone, facebook.com/somepage, tiktok.com/@someone,
// tweet ids, dev.to and GitHub user paths (the owner, 14 Dec 2026), medium.com/@name and blog subdomains.
// Masked by every sender unless OATH_MASK_HANDLES=0 (the owner, 14 Dec 2026: recorder and backfill alike). Package names (@sentry/node) and
// code at-words (@media, @param, @ts-ignore) are kept: they are not names.
const AT_WORDS = new Set(["media", "import", "keyframes", "font-face", "supports", "layer", "tailwind", "apply", "container", "property", "charset", "namespace", "page", "param", "returns", "return", "type", "typedef", "template", "example", "see", "deprecated", "ts-ignore", "ts-expect-error", "ts-nocheck", "latest", "next", "canary", "beta"]);
// Any subdomain (api.fxtwitter.com, mobile.twitter.com), and the X/Twitter mirror sites (found 14 Dec 2026: an
// api.fxtwitter.com/<name>/status/<id> link got through, because only x.com and twitter.com were known).
const SOCIAL = /\b((?:[a-z0-9-]+\.)*(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx|nitter|facebook|fb|instagram|tiktok|threads|linkedin|youtube)\.(?:com|net)\/)((?:in\/|@)?)([A-Za-z0-9_.-]{2,60})/gi;
const NOT_A_PROFILE = new Set(["in", "1.1", "graphql", "oauth", "oauth2", "i", "home", "search", "explore", "settings", "hashtag", "intent", "share", "sharer", "ads", "business", "help", "login", "signup", "notifications", "messages", "compose", "watch", "groups", "events", "marketplace", "privacy", "policies", "legal", "about", "developers", "api", "tos", "status", "results", "feed", "reel", "reels", "p", "stories", "tv", "shorts", "channel", "c", "embed", "plugins", "dialog", "profile.php", "pages", "people", "company", "school", "jobs", "pulse", "posts", "video", "videos", "photo", "photos", "music", "tag", "discover", "foryou", "following", "live", "creator", "ads_library", "adslibrary", "tr"]);

// Tweet links: the status id names its author as surely as the handle does (anyone can open it), so it goes too.
// Matched after SOCIAL, so x.com/<handle>/status/<id> and x.com/i/web/status/<id> are both caught.
const STATUS = /\b((?:[a-z0-9-]+\.)*(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx|nitter)\.(?:com|net)\/(?:[^\s/?#]+\/){0,2}status(?:es)?\/)(\d{6,25})/gi;
// dev.to user and organisation paths: dev.to/<name>/<slug>, dev.to/feed/<name>. The site's own pages stay.
const DEVTO = /\b((?:www\.)?dev\.to\/(?:feed\/)?)([A-Za-z0-9_-]{2,40})(?=$|[/?#\s"'`)\]<>,;:]|\.(?!\w))/gi;
const DEVTO_SITE = new Set(["t", "api", "search", "settings", "enter", "new", "top", "latest", "about", "privacy", "terms", "code-of-conduct", "faq", "dashboard", "notifications", "readinglist", "listings", "videos", "podcasts", "pod", "challenges", "sponsors", "shop", "connect", "report-abuse", "users", "social_previews", "admin", "help", "badges", "tags", "signout_confirm", "contact", "community", "mod", "onboarding", "feed", "devteam", "series", "sitemap", "robots.txt"]);
// GitHub owners (people and organisations): github.com/<owner>/<repo>, gist, raw files, the API, and
// <owner>.github.io. GitHub's own pages and well-known public software organisations stay.
const GITHUB = /\b((?:www\.)?github\.com\/(?:orgs|sponsors)\/|api\.github\.com\/(?:users|repos|orgs)\/|gist\.github\.com\/|raw\.githubusercontent\.com\/|(?:www\.)?github\.com\/)([A-Za-z0-9][A-Za-z0-9-]{0,38})(?=$|[/?#\s"'`)\]<>,;:]|\.(?!\w))/gi;
// Names as subdomains of blog and page hosts: <name>.github.io, <name>.hashnode.dev, <name>.substack.com.
const SUBDOMAIN = /\b([A-Za-z0-9][A-Za-z0-9-]{0,62})(\.(?:github\.io|hashnode\.dev|substack\.com|medium\.com|bsky\.social|tumblr\.com|blogspot\.com|wordpress\.com))\b/gi;
const SUBDOMAIN_SITE = new Set(["www", "api", "docs", "blog", "help", "support", "status", "cdn", "gql", "m", "mobile", "app", "pages", "on", "open", "gist", "raw", "auth", "login", "accounts", "policy", "about", "news", "engineering", "staff", "public", "go", "en", "dashboard"]);
// A profile as a host's first path segment: medium.com/@name/post, mastodon.social/@name, hashnode.com/@name.
// Found 14 Dec 2026: medium.com/@name/... got through, because "@name/" reads like a package scope
// (@sentry/node). Package sites, whose first segment really is a scope, are left alone.
const AT_PATH = /\b((?:[a-z0-9-]+\.)+[a-z]{2,}\/)@([A-Za-z0-9_.-]{1,60})/gi;
const PACKAGE_HOSTS = /(^|\.)(unpkg\.com|esm\.sh|esm\.run|jsr\.io|cdn\.skypack\.dev|ga\.jspm\.io|registry\.npmjs\.org|npmjs\.com|npm\.im|bundlephobia\.com|packagephobia\.com|deno\.land|cdn\.jsdelivr\.net|socket\.dev|yarnpkg\.com)\/$/i;
const GITHUB_SITE = new Set(["features", "pricing", "settings", "marketplace", "topics", "explore", "login", "logout", "join", "signup", "session", "sessions", "about", "security", "apps", "notifications", "issues", "pulls", "new", "search", "trending", "collections", "enterprise", "team", "customer-stories", "readme", "site", "contact", "codespaces", "copilot", "organizations", "account", "dashboard", "watching", "stars", "discussions", "events", "mobile", "home", "resources", "solutions", "open-source", "education", "git-guides", "advisories", "community", "blog", "changelog", "status", "pages", "graphql", "rate_limit", "user", "users", "repos", "gists", "orgs", "sponsors", "github", "actions", "getsentry", "vercel", "cloudflare", "anthropics", "microsoft", "google", "googleapis", "nodejs", "npm", "ollama", "openai", "vitejs", "withastro", "tailwindlabs", "prisma", "supabase", "stripe", "remix-run", "sveltejs", "denoland", "oven-sh", "aws", "awslabs", "aws-samples", "docker", "golang", "rust-lang", "python", "modelcontextprotocol", "honojs", "puppeteer", "facebook", "vuejs", "angular", "expressjs", "mozilla", "apple", "nextjs", "shadcn-ui", "radix-ui", "resend", "cloudflare-docs"]);
// Names in query strings: ?username=…, &screen_name=… (the dev.to and X APIs take them this way).
const USER_PARAM = /([?&](?:username|user_name|screen_name|handle|author)=)([^&\s"'<>#]+)/gi;

// A handle ends on a letter, digit or _, so "@somebody." keeps its full stop; one followed by "/" is a package.
export const HANDLE = /(?<![A-Za-z0-9._%+<>-])@([A-Za-z_][A-Za-z0-9_.-]{0,39}[A-Za-z0-9_])(?![A-Za-z0-9_.-]*\/)/g;
export { AT_WORDS, SOCIAL, NOT_A_PROFILE };

// Each kind of name: the pattern, whether a match is a name (not a site page or a package), and its mask.
// maskHandles masks them in this order; countHandles counts what's left, for the leak scans.
const NAMES = [
  ["profile links", SOCIAL, (m, host, prefix, name) => !!prefix || !NOT_A_PROFILE.has(name.toLowerCase()), (m, host, prefix) => `${host}${prefix}<handle>`],
  ["profile links", AT_PATH, (m, host) => !PACKAGE_HOSTS.test(host), (m, host) => `${host}@<handle>`],
  ["tweet ids", STATUS, () => true, (m, pre) => `${pre}<id>`],
  ["dev.to paths", DEVTO, (m, pre, name) => !DEVTO_SITE.has(name.toLowerCase()), (m, pre) => `${pre}<handle>`],
  ["GitHub paths", GITHUB, (m, pre, name) => !GITHUB_SITE.has(name.toLowerCase()), (m, pre) => `${pre}<handle>`],
  ["blog subdomains", SUBDOMAIN, (m, name) => !SUBDOMAIN_SITE.has(name.toLowerCase()), (m, name, rest) => `<handle>${rest}`],
  ["name parameters", USER_PARAM, (m, pre, v) => v !== "<handle>", (m, pre) => `${pre}<handle>`],
  ["@handles", HANDLE, (m, name) => !AT_WORDS.has(name.toLowerCase()), () => "@<handle>"],
];

export function maskHandles(text) {
  let s = String(text ?? "");
  for (const [, re, isName, mask] of NAMES) s = s.replace(re, (...a) => (isName(...a) ? mask(...a) : a[0]));
  return s;
}

/** Names still in the text, by kind: { "@handles": 2, "tweet ids": 1 }. Empty when there are none. */
export function handlesByKind(text) {
  const out = {};
  const s = String(text ?? "");
  for (const [kind, re, isName] of NAMES) for (const m of s.matchAll(new RegExp(re.source, re.flags))) if (isName(...m)) out[kind] = (out[kind] || 0) + 1;
  return out;
}
export const countHandles = (text) => Object.values(handlesByKind(text)).reduce((a, b) => a + b, 0);
