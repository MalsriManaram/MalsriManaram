#!/usr/bin/env node
/**
 * Dynamic GitHub Profile README Updater
 *
 * Zero-dependency Node.js (20+) script that:
 * 1. Fetches live GitHub stats, repositories, languages, and recent activity.
 * 2. Generates dark & light self-hosted SVG profile dashboard cards (assets/profile-card-*.svg).
 * 3. Fetches latest Medium articles from RSS (gracefully falls back if none/unavailable).
 * 4. Updates dynamic marker sections in README.md.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const USERNAME = process.env.GITHUB_USERNAME || "MalsriManaram";
const MEDIUM_HANDLES = (process.env.MEDIUM_HANDLES || "@malsrimanaram,malsrimanaram")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const TOKEN = process.env.GITHUB_TOKEN || "";

const ROOT_DIR = process.cwd();
const README_PATH = path.join(ROOT_DIR, "README.md");
const ASSETS_DIR = path.join(ROOT_DIR, "assets");

const DEV_QUOTES = [
  { text: "First, solve the problem. Then, write the code.", author: "John Johnson" },
  { text: "Simplicity is the soul of efficiency.", author: "Austin Freeman" },
  { text: "Make it work, make it right, make it fast.", author: "Kent Beck" },
  { text: "Code is like humor. When you have to explain it, it’s bad.", author: "Cory House" },
  { text: "Clean code always looks like it was written by someone who cares.", author: "Robert C. Martin" },
  { text: "Programs must be written for people to read, and only incidentally for machines to execute.", author: "Harold Abelson" },
  { text: "The best error message is the one that never shows up.", author: "Thomas Fuchs" },
  { text: "Any fool can write code that a computer can understand. Good programmers write code that humans can understand.", author: "Martin Fowler" },
  { text: "Debugging is twice as hard as writing the code in the first place.", author: "Brian Kernighan" },
  { text: "Talk is cheap. Show me the code.", author: "Linus Torvalds" },
  { text: "Before software can be reusable it first has to be usable.", author: "Ralph Johnson" },
  { text: "Good software, like wine, takes time.", author: "Joel Spolsky" },
];

const GRAPHQL_QUERY = `
query($login: String!) {
  user(login: $login) {
    name
    login
    createdAt
    followers { totalCount }
    following { totalCount }
    repositories(
      privacy: PUBLIC
      isFork: false
      first: 100
      orderBy: { field: PUSHED_AT, direction: DESC }
    ) {
      totalCount
      nodes {
        name
        description
        url
        stargazerCount
        forkCount
        pushedAt
        primaryLanguage {
          name
          color
        }
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges {
            size
            node {
              name
              color
            }
          }
        }
      }
    }
    contributionsCollection {
      totalCommitContributions
      totalPullRequestContributions
      totalIssueContributions
      contributionCalendar {
        totalContributions
      }
    }
  }
}
`;

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeMd(str) {
  return String(str ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatShortDate(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "N/A";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatIsoDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function truncate(str, maxLen) {
  const clean = String(str ?? "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

async function githubGraphQL(query, variables) {
  if (TOKEN) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": `${USERNAME}-profile-updater`,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      throw new Error(`GitHub GraphQL failed: ${res.status} ${res.statusText}`);
    }
    const json = await res.json();
    if (json.errors?.length) {
      throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
    }
    return json.data;
  }

  // Local fallback using authenticated gh CLI
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    args.push("-F", `${key}=${value}`);
  }
  const stdout = execFileSync("gh", args, { encoding: "utf8" });
  const json = JSON.parse(stdout);
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  return json.data;
}

async function githubRest(endpoint) {
  if (TOKEN) {
    const res = await fetch(`https://api.github.com/${endpoint}`, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": `${USERNAME}-profile-updater`,
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub REST ${endpoint} failed: ${res.status} ${res.statusText}`);
    }
    return res.json();
  }

  const stdout = execFileSync("gh", ["api", endpoint], { encoding: "utf8" });
  return JSON.parse(stdout);
}

function computeTopLanguages(repos) {
  const totals = new Map();
  for (const repo of repos) {
    if (repo.name.toLowerCase() === USERNAME.toLowerCase()) continue;
    const edges = repo.languages?.edges || [];
    for (const edge of edges) {
      const name = edge.node?.name;
      if (!name) continue;
      const prev = totals.get(name) || {
        name,
        color: edge.node.color || "#38bdf8",
        size: 0,
      };
      prev.size += edge.size || 0;
      totals.set(name, prev);
    }
  }

  const sorted = [...totals.values()].sort((a, b) => b.size - a.size);
  const totalBytes = sorted.reduce((sum, item) => sum + item.size, 0) || 1;
  return sorted.slice(0, 6).map((item) => ({
    ...item,
    percent: (item.size / totalBytes) * 100,
  }));
}

function buildProfileCardSvg(stats, topLangs, theme) {
  const isDark = theme === "dark";
  const palette = isDark
    ? {
        bg: "#0d1117",
        cardBg: "#161b22",
        border: "#30363d",
        title: "#f0f6fc",
        subtitle: "#8b949e",
        text: "#e6edf3",
        muted: "#8b949e",
        accent: "#38bdf8",
        barTrack: "#21262d",
        badgeBg: "#1f2937",
        badgeText: "#7dd3fc",
      }
    : {
        bg: "#ffffff",
        cardBg: "#f6f8fa",
        border: "#d0d7de",
        title: "#1f2328",
        subtitle: "#59636e",
        text: "#1f2328",
        muted: "#59636e",
        accent: "#0969da",
        barTrack: "#eaeef2",
        badgeBg: "#ddf4ff",
        badgeText: "#0969da",
      };

  const width = 840;
  const height = 240;

  // Build stacked language bar segments (width = 352px inside right column, aligned with 16px padding)
  const barWidth = 352;
  let offsetX = 0;
  const barSegments = topLangs
    .map((lang, idx) => {
      const segWidth =
        idx === topLangs.length - 1
          ? Math.max(0, barWidth - offsetX)
          : Math.max(4, Math.round((lang.percent / 100) * barWidth));
      const rect = `<rect x="${offsetX}" y="0" width="${segWidth}" height="10" fill="${escapeXml(lang.color)}" />`;
      offsetX += segWidth;
      return rect;
    })
    .join("\n        ");

  // Build 2-column language legend (up to 6 items)
  const legendItems = topLangs
    .map((lang, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = col * 182;
      const y = row * 28;
      return `
      <g transform="translate(${x}, ${y})">
        <circle cx="5" cy="-4" r="5" fill="${escapeXml(lang.color)}" />
        <text x="16" y="0" class="lang-name">${escapeXml(truncate(lang.name, 14))}</text>
        <text x="168" y="0" text-anchor="end" class="lang-pct">${lang.percent.toFixed(1)}%</text>
      </g>`;
    })
    .join("");

  const metrics = [
    { label: "Contributions (1Y)", value: String(stats.contributions) },
    { label: "Public Repos", value: String(stats.publicRepos) },
    { label: "Stars / Forks", value: `${stats.stars} / ${stats.forks}` },
    { label: "Followers", value: String(stats.followers) },
  ];

  const metricBoxes = metrics
    .map((m, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 24 + col * 202;
      const y = 76 + row * 76;
      return `
  <g transform="translate(${x}, ${y})">
    <rect width="188" height="64" rx="10" fill="${palette.cardBg}" stroke="${palette.border}" stroke-width="1" />
    <text x="14" y="24" class="metric-label">${escapeXml(m.label)}</text>
    <text x="14" y="49" class="metric-value">${escapeXml(m.value)}</text>
  </g>`;
    })
    .join("");

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXml(stats.name)} Live GitHub Dashboard">
  <defs>
    <clipPath id="langBarClip">
      <rect x="0" y="0" width="${barWidth}" height="10" rx="5" />
    </clipPath>
    <style>
      .title { font: 700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${palette.title}; }
      .subtitle { font: 500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${palette.subtitle}; }
      .badge-text { font: 600 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; fill: ${palette.badgeText}; }
      .metric-label { font: 600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${palette.muted}; text-transform: uppercase; letter-spacing: 0.4px; }
      .metric-value { font: 700 22px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; fill: ${palette.accent}; }
      .section-title { font: 600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${palette.muted}; text-transform: uppercase; letter-spacing: 0.5px; }
      .lang-name { font: 600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: ${palette.text}; }
      .lang-pct { font: 500 12px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; fill: ${palette.muted}; }
    </style>
  </defs>

  <!-- Outer Container -->
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="14" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1.5" />

  <!-- Header -->
  <circle cx="30" cy="30" r="5" fill="#ff5f56" />
  <circle cx="48" cy="30" r="5" fill="#ffbd2e" />
  <circle cx="66" cy="30" r="5" fill="#27c93f" />
  <text x="86" y="35" class="title">${escapeXml(stats.name)} · Live GitHub Overview</text>
  <text x="86" y="54" class="subtitle">@${escapeXml(stats.login)} · Member since ${escapeXml(stats.memberSince)} · Self-hosted via GitHub Actions</text>

  <!-- Updated Pill -->
  <rect x="688" y="18" width="128" height="24" rx="12" fill="${palette.badgeBg}" />
  <text x="752" y="34" text-anchor="middle" class="badge-text">SYNC ${escapeXml(stats.updatedDate)}</text>

  <!-- Left Column: Metric Tiles -->
  ${metricBoxes}

  <!-- Right Column: Language Distribution -->
  <g transform="translate(432, 76)">
    <rect width="384" height="140" rx="10" fill="${palette.cardBg}" stroke="${palette.border}" stroke-width="1" />
    <text x="16" y="26" class="section-title">Top Languages (by code size)</text>
    <g transform="translate(16, 38)">
      <rect x="0" y="0" width="${barWidth}" height="10" rx="5" fill="${palette.barTrack}" />
      <g clip-path="url(#langBarClip)">
        ${barSegments}
      </g>
    </g>
    <g transform="translate(16, 74)">
      ${legendItems || `<text x="0" y="0" class="subtitle">No language data yet</text>`}
    </g>
  </g>
</svg>
`;
}

function buildRecentReposMarkdown(repos) {
  const filtered = repos
    .filter((r) => r.name.toLowerCase() !== USERNAME.toLowerCase())
    .slice(0, 5);

  if (!filtered.length) {
    return "_No public repositories found yet._";
  }

  const rows = filtered.map((repo) => {
    const desc = repo.description
      ? escapeMd(truncate(repo.description, 88))
      : "_No description provided_";
    const lang = repo.primaryLanguage?.name ? `\`${escapeMd(repo.primaryLanguage.name)}\`` : "—";
    const updated = formatShortDate(repo.pushedAt);
    return `| [**${escapeMd(repo.name)}**](${repo.url}) | ${desc} | ${lang} | ⭐ ${repo.stargazerCount} | ${updated} |`;
  });

  return [
    "| Repository | Description | Language | Stars | Last Push |",
    "| :--- | :--- | :---: | :---: | :---: |",
    ...rows,
  ].join("\n");
}

function buildRecentActivityMarkdown(events) {
  const sorted = [...events]
    .filter((e) => e?.repo?.name?.toLowerCase() !== `${USERNAME}/${USERNAME}`.toLowerCase())
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  const lines = [];
  const pushGroups = new Map();

  for (const ev of sorted) {
    if (lines.length >= 5) break;

    const repoName = ev.repo?.name || "";
    const repoUrl = `https://github.com/${repoName}`;
    const dateLabel = formatShortDate(ev.created_at);

    if (ev.type === "PushEvent") {
      const branch = (ev.payload?.ref || "refs/heads/main").replace("refs/heads/", "");
      const groupKey = `${repoName}|${branch}|${dateLabel}`;
      if (pushGroups.has(groupKey)) {
        const entry = pushGroups.get(groupKey);
        entry.count += 1;
        lines[entry.index] = `- 🔨 Pushed **${entry.count} updates** to \`${branch}\` in [**${repoName}**](${repoUrl}) _(${dateLabel})_`;
        continue;
      }
      const idx = lines.length;
      pushGroups.set(groupKey, { index: idx, count: 1 });
      lines.push(`- 🔨 Pushed to \`${branch}\` in [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "PullRequestEvent") {
      const action = ev.payload?.action || "updated";
      const prNum = ev.payload?.number;
      const prUrl = ev.payload?.pull_request?.html_url || repoUrl;
      lines.push(`- 🔀 ${action[0].toUpperCase()}${action.slice(1)} PR [#${prNum}](${prUrl}) in [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "IssuesEvent") {
      const action = ev.payload?.action || "updated";
      const issueNum = ev.payload?.issue?.number;
      const issueUrl = ev.payload?.issue?.html_url || repoUrl;
      lines.push(`- 🐛 ${action[0].toUpperCase()}${action.slice(1)} issue [#${issueNum}](${issueUrl}) in [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "CreateEvent") {
      const refType = ev.payload?.ref_type || "repository";
      const ref = ev.payload?.ref ? ` \`${ev.payload.ref}\`` : "";
      lines.push(`- ✨ Created ${refType}${ref} in [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "ReleaseEvent") {
      const tag = ev.payload?.release?.tag_name || "new release";
      lines.push(`- 🚀 Published release \`${tag}\` in [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "WatchEvent") {
      lines.push(`- ⭐ Starred [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    } else if (ev.type === "ForkEvent") {
      lines.push(`- 🍴 Forked [**${repoName}**](${repoUrl}) _(${dateLabel})_`);
    }
  }

  if (!lines.length) {
    return "_No recent public activity in the last 90 days — busy building behind the scenes!_";
  }
  return lines.join("\n");
}

function stripCdata(str) {
  return String(str ?? "")
    .replace(/^<!\[CDATA\[/, "")
    .replace(/\]\]>$/, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function parseRssItems(xml) {
  const items = [];
  const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches) {
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const dateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    if (!titleMatch || !linkMatch) continue;
    items.push({
      title: stripCdata(titleMatch[1]),
      link: stripCdata(linkMatch[1]).split("?")[0],
      pubDate: dateMatch ? formatShortDate(stripCdata(dateMatch[1])) : "",
    });
  }
  return items;
}

async function fetchMediumPostsMarkdown() {
  for (const handle of MEDIUM_HANDLES) {
    const feedUrl = `https://medium.com/feed/${handle}`;
    try {
      const res = await fetch(feedUrl, {
        headers: { "User-Agent": `${USERNAME}-profile-updater` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const items = parseRssItems(xml).slice(0, 5);
      if (items.length > 0) {
        return items
          .map((item) => `- 📝 [${item.title}](${item.link})${item.pubDate ? ` _(${item.pubDate})_` : ""}`)
          .join("\n");
      }
    } catch {
      // Ignore network/RSS errors and fall through to next handle or fallback message
    }
  }

  return `_No published Medium articles synced yet — follow my writing on [Medium](https://medium.com/malsrimanaram)!_`;
}

function getDailyQuoteMarkdown(now = new Date()) {
  const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 0);
  const dayOfYear = Math.floor((now.getTime() - startOfYear) / 86_400_000);
  const quote = DEV_QUOTES[dayOfYear % DEV_QUOTES.length];
  return `> *"${quote.text}"*  \n> — **${quote.author}**`;
}

function replaceSection(content, markerName, replacement) {
  const startTag = `<!-- ${markerName}:START -->`;
  const endTag = `<!-- ${markerName}:END -->`;
  const regex = new RegExp(`${startTag}[\\s\\S]*?${endTag}`, "m");
  if (!regex.test(content)) {
    throw new Error(`Missing marker ${startTag} ... ${endTag} in README.md`);
  }
  return content.replace(regex, `${startTag}\n${replacement}\n${endTag}`);
}

async function main() {
  const now = new Date();
  const updatedDate = formatIsoDate(now);

  console.log(`Fetching GitHub profile data for ${USERNAME}...`);
  const data = await githubGraphQL(GRAPHQL_QUERY, { login: USERNAME });
  const user = data.user;
  if (!user) {
    throw new Error(`GitHub user '${USERNAME}' not found.`);
  }

  const repos = user.repositories?.nodes || [];
  const totalStars = repos.reduce((sum, r) => sum + (r.stargazerCount || 0), 0);
  const totalForks = repos.reduce((sum, r) => sum + (r.forkCount || 0), 0);
  const topLangs = computeTopLanguages(repos);

  const stats = {
    name: user.name || user.login,
    login: user.login,
    memberSince: String(new Date(user.createdAt).getUTCFullYear()),
    publicRepos: user.repositories?.totalCount ?? repos.length,
    stars: totalStars,
    forks: totalForks,
    followers: user.followers?.totalCount ?? 0,
    contributions: user.contributionsCollection?.contributionCalendar?.totalContributions ?? 0,
    updatedDate,
  };

  // Generate self-hosted dark & light SVG dashboard cards
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(ASSETS_DIR, "profile-card-dark.svg"),
    buildProfileCardSvg(stats, topLangs, "dark"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ASSETS_DIR, "profile-card-light.svg"),
    buildProfileCardSvg(stats, topLangs, "light"),
    "utf8"
  );
  console.log("Generated assets/profile-card-dark.svg and assets/profile-card-light.svg");

  // Fetch recent public GitHub activity
  let events = [];
  try {
    events = await githubRest(`users/${USERNAME}/events/public?per_page=30`);
  } catch (err) {
    console.warn(`Warning: could not fetch public events: ${err.message}`);
  }

  // Fetch Medium posts
  const mediumMd = await fetchMediumPostsMarkdown();

  // Update README.md sections
  let readme = fs.readFileSync(README_PATH, "utf8");
  readme = replaceSection(readme, "RECENT_REPOS", buildRecentReposMarkdown(repos));
  readme = replaceSection(readme, "RECENT_ACTIVITY", buildRecentActivityMarkdown(events));
  readme = replaceSection(readme, "MEDIUM_POSTS", mediumMd);
  readme = replaceSection(readme, "DAILY_QUOTE", getDailyQuoteMarkdown(now));
  readme = replaceSection(
    readme,
    "LAST_UPDATED",
    `<sub>⚡ Automatically synced by GitHub Actions on <strong>${formatShortDate(now.toISOString())}</strong> (UTC)</sub>`
  );

  fs.writeFileSync(README_PATH, readme, "utf8");
  console.log("Updated README.md successfully.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
