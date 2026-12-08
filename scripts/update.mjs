#!/usr/bin/env node
/**
 * Update this project to the latest version of MailLess.
 *
 * The "Deploy to Cloudflare" button copies the template into your own GitHub account as a brand-new
 * repository with a single commit, so `git pull` can't merge updates into it. This script instead lays the
 * latest files over your copy and keeps the two things Cloudflare wrote for you:
 *   - your Worker name and database id in wrangler.jsonc, and your R2 bucket if you added one
 *   - your Worker name in package.json
 * It never commits or pushes. You review the result with `git diff`, then commit and push yourself;
 * the push is what rebuilds and redeploys your Worker.
 *
 * Usage:  npm run update            (or, the first time:  curl -fsSL <raw url of this file> | node -)
 *         npm run update -- --dry-run     show what would change, change nothing
 *         npm run update -- --force       run even with uncommitted changes
 * Options: --repo <git url or path>  --branch <name>
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

const DEFAULT_REPO = "https://github.com/HarshalKudale/mailless";
/** Never copied from the template, never deleted from your copy. */
const KEEP = [".git", ".github", "node_modules", "dist", ".wrangler", ".dev.vars"];
const MARKER = ".upstream-commit";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dryRun = flag("--dry-run");
const repo = option("--repo") ?? DEFAULT_REPO;
const branch = option("--branch");

const say = (msg = "") => console.log(msg);
const fail = (msg) => { console.error(`\n${msg}\n`); process.exit(1); };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const isKept = (rel) => KEEP.some((k) => rel === k || rel.startsWith(k + "/"));

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(base, full).split(sep).join("/");
    if (rel === ".git") continue;
    if (statSync(full).isDirectory()) walk(full, base, out);
    else out.push(rel);
  }
  return out;
}

/** Take the template's wrangler.jsonc, but keep this project's Worker name, database id and R2 bucket. */
function mergeWrangler(latest, mine) {
  let out = latest;
  const name = mine.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
  if (name) out = out.replace(/"name"\s*:\s*"[^"]+"/, `"name": "${name}"`);
  const dbId = mine.match(/"database_id"\s*:\s*"([^"]+)"/)?.[1];
  if (dbId) {
    out = /"database_id"\s*:/.test(out)
      ? out.replace(/"database_id"\s*:\s*"[^"]*"/, `"database_id": "${dbId}"`)
      : out.replace(/("database_name"\s*:\s*"[^"]+")/, `$1,\n\t\t\t"database_id": "${dbId}"`);
  }
  const bucket = mine.replace(/^\s*\/\/.*$/gm, "").match(/"r2_buckets"\s*:\s*\[[^\]]*\]/)?.[0];
  if (bucket) out = out.replace(/"d1_databases"\s*:/, () => `${bucket},\n\t"d1_databases":`);
  return out;
}

/** Take the template's package.json, but keep this project's name. */
function mergePackage(latest, mine) {
  const next = JSON.parse(latest);
  const name = JSON.parse(mine).name;
  if (name) next.name = name;
  return JSON.stringify(next, null, 2) + "\n";
}

// ---- checks --------------------------------------------------------------------------------------
const root = process.cwd();
if (!existsSync(join(root, "package.json")) || !existsSync(join(root, "wrangler.jsonc"))) fail("Run this from your project folder (the one with package.json and wrangler.jsonc).");
let top;
try { top = git(root, "rev-parse", "--show-toplevel"); } catch { fail("This folder isn't a git repository. Clone your copy from GitHub first."); }
if (realpathSync(top) !== realpathSync(root)) fail("Run this from the top folder of your project.");
if (!dryRun && !flag("--force") && git(root, "status", "--porcelain")) {
  fail("You have uncommitted changes. Commit or stash them first so you can review the update on its own.\n(Or run with --force.)");
}

// ---- fetch the latest template -----------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "cmfr-update-"));
const src = join(tmp, "src");
try {
  say(`Fetching the latest version from ${repo}${branch ? ` (${branch})` : ""}…`);
  try {
    execFileSync("git", ["clone", "--quiet", "--depth", "1", ...(branch ? ["--branch", branch] : []), repo.startsWith("/") ? `file://${repo}` : repo, src], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    fail(`Couldn't download the latest version.\n${String(e.stderr || e.message).trim()}`);
  }
  const commit = git(src, "rev-parse", "HEAD");
  const subject = git(src, "log", "-1", "--format=%s");
  const marker = join(root, MARKER);
  const current = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  if (current === commit && !flag("--force")) {
    say(`\nAlready up to date (${commit.slice(0, 7)}).`);
    process.exit(0);
  }

  // ---- work out the changes -----------------------------------------------------------------------
  const latest = walk(src).filter((f) => !isKept(f));
  const mine = new Set(git(root, "ls-files").split("\n").filter(Boolean));
  const latestSet = new Set(latest);
  const added = [], changed = [], same = [];
  const contents = new Map();
  for (const rel of latest) {
    const next = readFileSync(join(src, rel));
    let body = next;
    const here = join(root, rel);
    if (existsSync(here)) {
      if (rel === "wrangler.jsonc") body = Buffer.from(mergeWrangler(next.toString("utf8"), readFileSync(here, "utf8")));
      if (rel === "package.json") body = Buffer.from(mergePackage(next.toString("utf8"), readFileSync(here, "utf8")));
      (readFileSync(here).equals(body) ? same : changed).push(rel);
    } else added.push(rel);
    contents.set(rel, body);
  }
  const removed = [...mine].filter((f) => !latestSet.has(f) && !isKept(f) && f !== MARKER);

  const show = (title, list) => {
    if (!list.length) return;
    say(`\n${title} (${list.length})`);
    for (const f of list.slice(0, 12)) say(`  ${f}`);
    if (list.length > 12) say(`  …and ${list.length - 12} more`);
  };
  say(`\nLatest: ${commit.slice(0, 7)}  ${subject}`);
  show("Added", added);
  show("Updated", changed);
  show("Removed (not in the latest version)", removed);
  if (!added.length && !changed.length && !removed.length) {
    say("\nYour files already match the latest version.");
    if (!dryRun) writeFileSync(marker, commit + "\n");
    process.exit(0);
  }
  if (dryRun) { say("\nDry run: nothing was changed."); process.exit(0); }

  // ---- apply -----------------------------------------------------------------------------------
  for (const [rel, body] of contents) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body);
  }
  for (const rel of removed) rmSync(join(root, rel), { force: true });
  writeFileSync(marker, commit + "\n");

  say("\nDone. Kept your Worker name and database.");
  say("\nNext:");
  say("  1. Review:   git diff");
  say("  2. Publish:  git add -A && git commit -m \"Update MailLess\" && git push");
  say("Pushing rebuilds your Worker. Your forms, messages and settings are untouched.");
  say("Anything you edited yourself in these files was replaced; `git diff` shows it, and `git checkout -- <file>` brings it back.");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
