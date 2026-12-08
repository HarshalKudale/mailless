// What kind of message this is, and what is worth saying about it. Used by the dashboard to pick a layout, and by the
// Worker to give an event a subject.

export type Fields = [string, string][];

export interface MessageShape {
  payload: Fields;
  /** How the body was sent: "json" or "form". Null on messages stored before this was recorded. */
  content_type?: string | null;
  /** The sender's event header as "github:issues". */
  event?: string | null;
  user_agent?: string | null;
  auth_via?: string | null;
  inbox_kind?: string;
}

/** `form`: a person wrote it on a website. `github`: a GitHub event. `data`: nested JSON. `text`: plain fields. */
export type Source = "form" | "github" | "data" | "text";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** The object or list a stored value holds, if it holds one. (Nested JSON is stored as text, one string per top-level field.) */
export function parseJson(v: string): object | null {
  if (!/^\s*[[{]/.test(v)) return null;
  try {
    const p = JSON.parse(v) as unknown;
    return p && typeof p === "object" ? p : null;
  } catch {
    return null; // cut short when stored, or just text that starts with a bracket
  }
}

/** The fields with their structure back. A form post has none: whatever was typed stays text. */
export function toData(fields: Fields, contentType?: string | null): [string, unknown][] {
  return fields.map(([k, v]) => [k, contentType === "form" || contentType === "text" ? v : parseJson(v) ?? v]);
}

export function sourceOf(m: MessageShape): Source {
  // A browser post comes from a stranger, who can put anything in its headers: it is never taken for an event.
  if (m.auth_via === "origin") return "form";
  if (m.event?.startsWith("github:") || m.user_agent?.startsWith("GitHub-Hookshot/")) return "github";
  if (m.inbox_kind === "form") return "form";
  return toData(m.payload, m.content_type).some(([, v]) => typeof v === "object") ? "data" : "text";
}

/**
 * An object, from whatever is stored: JSON, or (for a list preview or a value cut short) text that still has
 * `key: value` lines in it. The first line for each key wins.
 */
function objectFrom(v: unknown): Obj {
  if (isObj(v)) return v;
  if (typeof v !== "string") return {};
  const out: Obj = {};
  for (const [, k, value] of v.matchAll(/^\s*"?(\w+)"?: "?(.*?)"?,?$/gm)) if (!(k in out)) out[k] = value;
  return out;
}

const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");

export interface GithubView {
  event: string;
  title: string;
  actor: string;
  repo: string;
  /** A page on github.com about this event, or "". */
  url: string;
  /** What a person wrote (or the commit messages), as plain text. */
  body: string;
  facts: [string, string][];
}

/** Which event this is when no header was recorded, judged by what it contains. */
function guessEvent(d: Obj): string {
  if ("zen" in d) return "ping";
  if ("comment" in d) return "issue" in d ? "issue_comment" : "pull_request_review_comment";
  if ("review" in d) return "pull_request_review";
  for (const k of ["pull_request", "release", "workflow_run"]) if (k in d) return k;
  if ("issue" in d) return "issues";
  return "ref" in d && "commits" in d ? "push" : "event";
}

export function githubView(m: MessageShape): GithubView {
  let d: Obj = Object.fromEntries(toData(m.payload, null));
  // Rejected before the form-encoded body was unwrapped: the whole event sits in one `payload` field.
  if (m.payload.length === 1 && isObj(d.payload)) d = d.payload;

  const event = m.event?.replace(/^github:/, "") || guessEvent(d);
  const action = text(d.action).replace(/_/g, " ");
  const repository = objectFrom(d.repository);
  const issue = objectFrom(d.issue);
  const pr = objectFrom(d.pull_request);
  const comment = objectFrom(d.comment);
  const review = objectFrom(d.review);
  const release = objectFrom(d.release);
  const run = objectFrom(d.workflow_run);
  const thing = d.pull_request ? pr : issue;
  const ref = text(d.ref);
  const branch = ref.replace(/^refs\/(heads|tags)\//, "");
  const commits = Array.isArray(d.commits) ? d.commits.filter(isObj) : [];
  const repo = text(repository.full_name);
  const about = [thing.number ? `#${text(thing.number)}` : "", text(thing.title)].filter(Boolean).join(" ");
  const of = (head: string, tail: string) => (tail ? `${head}: ${tail}` : head);
  const on = (head: string) => (about ? `${head} on ${about}` : head);

  let title: string;
  let body = "";
  let url = "";
  switch (event) {
    case "ping":
      title = of("Webhook connected", repo);
      body = text(d.zen);
      break;
    case "issues":
      title = of(`Issue ${action}`.trim(), about);
      body = text(issue.body);
      url = text(issue.html_url);
      break;
    case "pull_request":
      title = of(`Pull request ${action === "closed" && String(pr.merged) === "true" ? "merged" : action === "synchronize" ? "updated" : action}`.trim(), about);
      body = text(pr.body);
      url = text(pr.html_url);
      break;
    case "issue_comment":
    case "pull_request_review_comment":
      title = on(action && action !== "created" ? `Comment ${action}` : "New comment");
      body = text(comment.body);
      url = text(comment.html_url);
      break;
    case "pull_request_review":
      title = on(`Review ${text(review.state).replace(/_/g, " ") || action}`.trim());
      body = text(review.body);
      url = text(review.html_url);
      break;
    case "push": {
      const what = ref.startsWith("refs/tags/") ? "tag" : "branch";
      title = String(d.deleted) === "true" ? `Deleted ${what} ${branch}` : what === "tag" ? `Pushed tag ${branch}` : `${commits.length} ${commits.length === 1 ? "commit" : "commits"} pushed to ${branch}`;
      body = commits.map((c) => `• ${text(c.message).split("\n")[0]}`).join("\n");
      url = text(d.compare);
      break;
    }
    case "release":
      title = of(`Release ${action}`.trim(), text(release.tag_name) || text(release.name));
      body = text(release.body);
      url = text(release.html_url);
      break;
    case "workflow_run":
      title = of(`${text(run.name) || "Workflow"} ${(text(run.conclusion) || action).replace(/_/g, " ")}`.trim(), text(run.head_branch));
      body = text(run.display_title);
      url = text(run.html_url);
      break;
    default:
      title = of(`GitHub ${event.replace(/_/g, " ")}`, action);
  }

  const labels = Array.isArray(thing.labels) ? thing.labels.map((l) => text(objectFrom(l).name)).filter(Boolean).join(", ") : "";
  const head = text(objectFrom(pr.head).ref);
  const base = text(objectFrom(pr.base).ref);
  const facts: [string, string][] = [
    ["Repository", repo],
    ["Event", event.replace(/_/g, " ")],
    ["State", text(thing.state)],
    ["Branch", head && base ? `${head} → ${base}` : event === "push" ? branch : text(run.head_branch)],
    ["Labels", labels],
  ];

  url = url || text(repository.html_url);
  return {
    event,
    title,
    actor: text(objectFrom(d.sender).login),
    repo,
    url: url.startsWith("https://github.com/") ? url : "",
    body,
    facts: facts.filter(([, v]) => v),
  };
}
