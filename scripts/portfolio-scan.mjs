#!/usr/bin/env node
/**
 * portfolio-scan.mjs — Portfolio truth scanner for AppWatch.
 *
 * Where appwatch-config.json + the pinger tell you what's UP, this tells you
 * what EXISTS and whether it has drifted from the standard. It rebuilds the
 * inventory from ground truth every run, so the table can never go stale.
 *
 * Sources of truth (no npm deps — shells out to authenticated CLIs):
 *   - GitHub:  `gh repo list` + per-repo package.json via the API
 *   - Vercel:  `vercel projects ls` (best-effort repo<->project matching)
 *
 * Emits:
 *   - portfolio.json   machine-readable snapshot
 *   - PORTFOLIO.md     regenerated human table, grouped by category, with flags
 *
 * Flags it raises (the discrepancies that bite):
 *   DRIFT      uses @supabase/*            (violates the Neon-only standard)
 *   NO-DEPLOY  active repo, no Vercel match (may be undeployed or CF-hosted)
 *   ARCHIVED   archived on GitHub
 *   STALE      no push in > STALE_DAYS
 *   $          has Stripe (can take money)
 *
 * Usage:  node scripts/portfolio-scan.mjs [--owner Eddiebm] [--team eddiebms-projects]
 */

import { execFileSync, execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const OWNER = opt("--owner", "Eddiebm");
// Use the team_ ID, not the slug: `vercel projects ls --scope <slug>` resolves to
// an empty personal scope and returns nothing; the team_ ID returns the real list.
const TEAM = opt("--team", process.env.VERCEL_TEAM || "team_xEdbPPlzZmOVGOxap6gPbbW2");
const STALE_DAYS = Number(opt("--stale-days", "90"));
// Date is injected so the script is deterministic in CI (and so we never call
// Date.now() in environments that forbid it). Falls back to real now locally.
const NOW = Number(opt("--now", String(Date.now())));

function sh(cmd, cmdArgs, allowFail = false) {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (allowFail) return "";
    throw new Error(`${cmd} ${cmdArgs.join(" ")} failed: ${err.message}`);
  }
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// ---------------------------------------------------------------------------
// 1. GitHub repos
// ---------------------------------------------------------------------------
console.error(`[scan] listing GitHub repos for ${OWNER} ...`);
const repos = JSON.parse(
  sh("gh", [
    "repo", "list", OWNER,
    "--limit", "400",
    "--json", "name,pushedAt,isArchived,diskUsage,primaryLanguage,visibility,description,url",
  ])
);
console.error(`[scan] ${repos.length} repos`);

// ---------------------------------------------------------------------------
// 2. Vercel projects (best-effort — names often differ from repo names)
// ---------------------------------------------------------------------------
console.error(`[scan] listing Vercel projects (team ${TEAM}) ...`);
// The Vercel CLI writes its table to STDERR and paginates 20/page, exposing the
// next cursor as "vercel project ls --next <ts>". Merge stderr (2>&1) and follow
// the cursor. --token lets it run in CI; locally it uses the cached login.
function vercelProjectsAll() {
  const token = process.env.VERCEL_TOKEN ? ` --token ${process.env.VERCEL_TOKEN}` : "";
  const names = [];
  let next = "";
  for (let page = 0; page < 25; page++) {
    const cmd = `vercel projects ls --scope ${TEAM}${token}${next ? " --next " + next : ""} 2>&1`;
    let out = "";
    try {
      out = execSync(cmd, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      out = (e.stdout || "") + (e.stderr || "");
    }
    let foundNext = "";
    for (const line of out.split("\n")) {
      const nm = line.match(/--next (\d+)/);
      if (nm) { foundNext = nm[1]; continue; }
      if (!/^\s{2,}\S/.test(line)) continue;       // only indented table rows
      const name = line.trim().split(/\s{2,}/)[0];  // first column = project name
      if (!name || name === "Project") continue;     // skip "Project Name" header
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) continue;
      names.push(name);
    }
    if (!foundNext) break;
    next = foundNext;
  }
  return [...new Set(names)];
}
let vercelProjects = vercelProjectsAll();
console.error(`[scan] ${vercelProjects.length} Vercel projects`);

// Known repo -> Vercel project aliases (names that fuzzy-match can't catch).
const VERCEL_ALIASES = {
  BUSOS: "busos-app",
  CodeMama: "code-mama",
  govops: "govops-2pz2",
  "cbt611h-grant-portal": "grant-portal",
  "lexos-africa": "lexosafrica",
};

function matchVercel(repoName) {
  if (VERCEL_ALIASES[repoName]) {
    return vercelProjects.includes(VERCEL_ALIASES[repoName]) ? VERCEL_ALIASES[repoName] : null;
  }
  const n = norm(repoName);
  // exact normalized first
  let hit = vercelProjects.find((p) => norm(p) === n);
  if (hit) return hit;
  // substring either direction, but skip ultra-generic project names ("app",
  // "web", "frontend") that would grab unrelated repos — those match exact-only.
  hit = vercelProjects.find((p) => {
    const np = norm(p);
    if (np.length < 5) return false;
    return np.includes(n) || n.includes(np);
  });
  return hit || null;
}

// ---------------------------------------------------------------------------
// 3. Per-repo stack signals from package.json
// ---------------------------------------------------------------------------
function stackOf(repoName) {
  const raw = sh(
    "gh",
    ["api", `repos/${OWNER}/${repoName}/contents/package.json`, "--jq", ".content"],
    true
  ).trim();
  if (!raw) return { hasPkg: false, deps: {} };
  let json;
  try {
    json = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return { hasPkg: false, deps: {} };
  }
  const deps = { ...(json.dependencies || {}), ...(json.devDependencies || {}) };
  const has = (re) => Object.keys(deps).some((d) => re.test(d));
  return {
    hasPkg: true,
    supabase: has(/^@supabase\//),
    neon: has(/^@neondatabase\//) || has(/(^|\b)pg($|\b)/),
    stripe: has(/^stripe$/) || has(/@stripe\//),
    jose: has(/^jose$/),
    next: has(/^next$/),
  };
}

// ---------------------------------------------------------------------------
// 4. Assemble
// ---------------------------------------------------------------------------
const rows = [];
let i = 0;
for (const r of repos) {
  i++;
  process.stderr.write(`\r[scan] stack ${i}/${repos.length} ${r.name.padEnd(34)}`);
  const stack = r.isArchived ? { hasPkg: false } : stackOf(r.name);
  const vercel = r.isArchived ? null : matchVercel(r.name);
  const ageDays = Math.floor((NOW - Date.parse(r.pushedAt)) / 86400000);
  const flags = [];
  if (r.isArchived) flags.push("ARCHIVED");
  if (stack.supabase) flags.push("DRIFT");
  if (!r.isArchived && !vercel) flags.push("NO-DEPLOY");
  if (!r.isArchived && ageDays > STALE_DAYS) flags.push("STALE");
  if (stack.stripe) flags.push("$");
  rows.push({
    name: r.name,
    description: r.description || "",
    lang: r.primaryLanguage?.name || "",
    visibility: r.visibility,
    sizeKB: r.diskUsage,
    pushed: r.pushedAt?.slice(0, 10) || "",
    ageDays,
    archived: r.isArchived,
    vercel,
    stack: {
      supabase: !!stack.supabase,
      neon: !!stack.neon,
      stripe: !!stack.stripe,
      jose: !!stack.jose,
      next: !!stack.next,
    },
    flags,
    url: r.url,
  });
}
process.stderr.write("\n");

// Unmatched Vercel projects (deploys with no obvious repo — orphans worth a look)
const matched = new Set(rows.map((r) => r.vercel).filter(Boolean));
const orphanProjects = vercelProjects.filter((p) => !matched.has(p));

// ---------------------------------------------------------------------------
// 5. Output
// ---------------------------------------------------------------------------
const active = rows.filter((r) => !r.archived);
const summary = {
  generatedAt: new Date(NOW).toISOString(),
  owner: OWNER,
  totals: {
    repos: rows.length,
    active: active.length,
    archived: rows.length - active.length,
    deployed: active.filter((r) => r.vercel).length,
    supabaseDrift: active.filter((r) => r.stack.supabase).length,
    onNeon: active.filter((r) => r.stack.neon).length,
    hasStripe: active.filter((r) => r.stack.stripe).length,
    stale: active.filter((r) => r.flags.includes("STALE")).length,
  },
  orphanVercelProjects: orphanProjects,
  repos: rows,
};
writeFileSync("portfolio.json", JSON.stringify(summary, null, 2));

// Markdown
const flagBadge = (f) =>
  ({ DRIFT: "🔴 DRIFT", ARCHIVED: "📦", "NO-DEPLOY": "·", STALE: "💤", $: "💰" }[f] || f);
const lines = [];
lines.push("<!-- AUTO-GENERATED by scripts/portfolio-scan.mjs — do not edit by hand -->");
lines.push(`# Portfolio Status — ground truth`);
lines.push("");
lines.push(`_Generated ${summary.generatedAt} from GitHub + Vercel. Re-run: \`node scripts/portfolio-scan.mjs\`._`);
lines.push("");
const t = summary.totals;
lines.push(
  `**${t.active} active** repos (${t.archived} archived) · **${t.deployed} deployed** · ` +
  `**${t.hasStripe} can bill** 💰 · **${t.onNeon} on Neon** ⚡ · ` +
  `**${t.supabaseDrift} Supabase drift** 🔴 · **${t.stale} stale** 💤`
);
lines.push("");
if (t.supabaseDrift > 0) {
  lines.push(`> 🔴 **Standard violation:** ${t.supabaseDrift} active repo(s) still import \`@supabase/*\` (Neon-only is the rule): ` +
    active.filter((r) => r.stack.supabase).map((r) => `\`${r.name}\``).join(", "));
  lines.push("");
}
lines.push("| Repo | Pushed | Deploy | Stack | Flags |");
lines.push("|---|---|---|---|---|");
for (const r of active.sort((a, b) => a.ageDays - b.ageDays)) {
  const stackBadges = [
    r.stack.next && "next",
    r.stack.neon && "⚡neon",
    r.stack.supabase && "🔴supabase",
    r.stack.stripe && "💰stripe",
    r.stack.jose && "jose",
  ].filter(Boolean).join(" ");
  const flags = r.flags.filter((f) => f !== "$").map(flagBadge).join(" ");
  lines.push(
    `| [${r.name}](${r.url}) | ${r.pushed} | ${r.vercel ? "✓ " + r.vercel : "—"} | ${stackBadges || "—"} | ${flags} |`
  );
}
lines.push("");
if (orphanProjects.length) {
  lines.push(`## Orphan Vercel projects (no matched repo — ${orphanProjects.length})`);
  lines.push(orphanProjects.map((p) => `\`${p}\``).join(", "));
  lines.push("");
}
lines.push("## Archived (" + (rows.length - active.length) + ")");
lines.push(rows.filter((r) => r.archived).map((r) => `\`${r.name}\``).join(", "));
lines.push("");
writeFileSync("PORTFOLIO.md", lines.join("\n"));

console.error(`[scan] wrote portfolio.json + PORTFOLIO.md`);
console.error(`[scan] ${t.active} active | ${t.deployed} deployed | ${t.hasStripe} billable | ${t.supabaseDrift} drift | ${orphanProjects.length} orphan deploys`);
