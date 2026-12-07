#!/usr/bin/env node
/**
 * Dynamic GitHub Profile Updater
 *
 * Zero-dependency Node.js (20+) script that:
 * 1. Fetches live all-time & 1-year GitHub contributions, repository stats, and top languages
 *    across all owned repositories (public + private when PROFILE_TOKEN is configured — without
 *    ever exposing private repository names).
 * 2. Generates dark & light SVG overview cards in assets/.
 * 3. Syncs your public GitHub Pinned Repositories into the Featured Work section of README.md
 *    (if no public repos are pinned yet, keeps the existing Featured Work cards intact).
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const USERNAME = process.env.GITHUB_USERNAME || "MalsriManaram";
const ROLE_LABEL = process.env.PROFILE_ROLE || "Full Stack Developer";
const TOKEN = process.env.GITHUB_TOKEN || "";

const ROOT_DIR = process.cwd();
const README_PATH = path.join(ROOT_DIR, "README.md");
const ASSETS_DIR = path.join(ROOT_DIR, "assets");

const PROFILE_QUERY = `
query($login: String!, $cursor: String) {
  user(login: $login) {
    name
    login
    createdAt
    followers { totalCount }
    pinnedItems(first: 6, types: REPOSITORY) {
      nodes {
        ... on Repository {
          name
          isPrivate
          description
          url
          homepageUrl
          stargazerCount
          forkCount
          primaryLanguage {
            name
            color
          }
          repositoryTopics(first: 4) {
            nodes {
              topic {
                name
              }
            }
          }
        }
      }
    }
    repositories(
      ownerAffiliations: [OWNER]
      isFork: false
      first: 100
      after: $cursor
      orderBy: { field: PUSHED_AT, direction: DESC }
    ) {
      totalCount
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        isPrivate
        stargazerCount
        forkCount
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

function escapeBadgeText(str) {
  return encodeURIComponent(
    String(str ?? "")
      .replace(/-/g, "--")
      .replace(/_/g, "__")
  );
}

function truncate(str, maxLen) {
  const clean = String(str ?? "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatNumber(num) {
  return Number(num || 0).toLocaleString("en-US");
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
    if (value !== null && value !== undefined) {
      args.push("-F", `${key}=${value}`);
    }
  }
  const stdout = execFileSync("gh", args, { encoding: "utf8" });
  const json = JSON.parse(stdout);
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  return json.data;
}

async function fetchAllTimeContributions(login, createdAtIso) {
  const startYear = new Date(createdAtIso).getUTCFullYear();
  const currentYear = new Date().getUTCFullYear();
  const fragments = [];

  for (let year = startYear; year <= currentYear; year += 1) {
    const from = `${year}-01-01T00:00:00Z`;
    const to = `${year}-12-31T23:59:59Z`;
    fragments.push(
      `y${year}: contributionsCollection(from: "${from}", to: "${to}") { contributionCalendar { totalContributions } }`
    );
  }

  const query = `query($login: String!) { user(login: $login) { ${fragments.join(" ")} } }`;
  const data = await githubGraphQL(query, { login });
  const userObj = data.user || {};

  let total = 0;
  for (let year = startYear; year <= currentYear; year += 1) {
    total += userObj[`y${year}`]?.contributionCalendar?.totalContributions || 0;
  }
  return total;
}

async function fetchFullProfileData(login) {
  let cursor = null;
  let userMeta = null;
  const allRepos = [];

  while (true) {
    const data = await githubGraphQL(PROFILE_QUERY, { login, cursor });
    const user = data.user;
    if (!user) {
      throw new Error(`GitHub user '${login}' not found.`);
    }
    if (!userMeta) {
      userMeta = user;
    }

    const repoConn = user.repositories;
    allRepos.push(...(repoConn?.nodes || []));

    if (!repoConn?.pageInfo?.hasNextPage || !repoConn?.pageInfo?.endCursor) {
      break;
    }
    cursor = repoConn.pageInfo.endCursor;
  }

  const allTimeContributions = await fetchAllTimeContributions(login, userMeta.createdAt);

  return {
    user: userMeta,
    repos: allRepos,
    allTimeContributions,
  };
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
    { label: "Total Contributions", value: formatNumber(stats.allTimeContributions) },
    { label: "Last 12 Months", value: formatNumber(stats.contributions1Y) },
    { label: "Repositories", value: formatNumber(stats.totalRepos) },
    { label: "Stars / Forks", value: `${formatNumber(stats.stars)} / ${formatNumber(stats.forks)}` },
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

  const followerLabel = stats.followers === 1 ? "1 Follower" : `${formatNumber(stats.followers)} Followers`;

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXml(stats.name)} GitHub Overview">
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
  <text x="86" y="35" class="title">${escapeXml(stats.name)}</text>
  <text x="86" y="54" class="subtitle">${escapeXml(ROLE_LABEL)} · @${escapeXml(stats.login)} · ${escapeXml(followerLabel)}</text>

  <!-- Role Pill -->
  <rect x="656" y="18" width="160" height="24" rx="12" fill="${palette.badgeBg}" />
  <text x="736" y="34" text-anchor="middle" class="badge-text">FULL STACK DEV</text>

  <!-- Left Column: Metric Tiles -->
  ${metricBoxes}

  <!-- Right Column: Language Distribution -->
  <g transform="translate(432, 76)">
    <rect width="384" height="140" rx="10" fill="${palette.cardBg}" stroke="${palette.border}" stroke-width="1" />
    <text x="16" y="26" class="section-title">Top Languages</text>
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

function normalizeUrl(url) {
  const trimmed = String(url ?? "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function renderPinnedRepoCell(repo, colspan = 1) {
  const desc = escapeXml(
    truncate(repo.description || "Explore the source code and documentation on GitHub.", 160)
  );
  const liveUrl = normalizeUrl(repo.homepageUrl);
  const links = [];
  if (liveUrl) {
    links.push(`<a href="${escapeXml(liveUrl)}" target="_blank" rel="noreferrer">Live Demo</a>`);
  }
  links.push(`<a href="${escapeXml(repo.url)}" target="_blank" rel="noreferrer">Repository</a>`);

  const badges = [];
  if (repo.primaryLanguage?.name) {
    const langColor = (repo.primaryLanguage.color || "#0ea5e9").replace(/^#/, "");
    badges.push(
      `<img src="https://img.shields.io/badge/${escapeBadgeText(repo.primaryLanguage.name)}-${langColor}?style=flat-square" alt="${escapeXml(repo.primaryLanguage.name)}" />`
    );
  }

  const topics = (repo.repositoryTopics?.nodes || [])
    .map((n) => n?.topic?.name)
    .filter(Boolean)
    .slice(0, 3);
  for (const topic of topics) {
    badges.push(
      `<img src="https://img.shields.io/badge/${escapeBadgeText(topic)}-1e293b?style=flat-square" alt="${escapeXml(topic)}" />`
    );
  }

  if (repo.stargazerCount > 0) {
    badges.push(
      `<img src="https://img.shields.io/badge/%E2%AD%90_${repo.stargazerCount}-0f172a?style=flat-square" alt="Stars" />`
    );
  }

  const widthAttr = colspan === 2 ? `colspan="2"` : `width="50%"`;
  const badgesBlock = badges.length
    ? `\n      <p>\n        ${badges.join("\n        ")}\n      </p>`
    : "";

  return `    <td ${widthAttr} valign="top">
      <h3><a href="${escapeXml(repo.url)}" target="_blank" rel="noreferrer">${escapeXml(repo.name)}</a></h3>
      <p>${desc}</p>
      <p>
        ${links.join(" ·\n        ")}
      </p>${badgesBlock}
    </td>`;
}

function buildFeaturedWorkHtml(pinnedRepos) {
  const rows = [];
  for (let i = 0; i < pinnedRepos.length; i += 2) {
    const first = pinnedRepos[i];
    const second = pinnedRepos[i + 1];
    if (second) {
      rows.push(`  <tr>\n${renderPinnedRepoCell(first)}\n${renderPinnedRepoCell(second)}\n  </tr>`);
    } else {
      rows.push(`  <tr>\n${renderPinnedRepoCell(first, 2)}\n  </tr>`);
    }
  }
  return `<table>\n${rows.join("\n")}\n</table>`;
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
  console.log(`Fetching GitHub overview & pinned repositories for ${USERNAME}...`);
  const { user, repos, allTimeContributions } = await fetchFullProfileData(USERNAME);

  const totalStars = repos.reduce((sum, r) => sum + (r.stargazerCount || 0), 0);
  const totalForks = repos.reduce((sum, r) => sum + (r.forkCount || 0), 0);
  const topLangs = computeTopLanguages(repos);

  const stats = {
    name: user.name || user.login,
    login: user.login,
    totalRepos: user.repositories?.totalCount ?? repos.length,
    stars: totalStars,
    forks: totalForks,
    followers: user.followers?.totalCount ?? 0,
    contributions1Y: user.contributionsCollection?.contributionCalendar?.totalContributions ?? 0,
    allTimeContributions,
  };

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
  console.log(
    `Generated SVG cards (${stats.allTimeContributions} all-time contributions, ${stats.contributions1Y} last 12m, ${stats.totalRepos} repos).`
  );

  // Only expose public pinned repositories in the public README
  const pinnedRepos = (user.pinnedItems?.nodes || []).filter((n) => n && n.name && !n.isPrivate);
  if (pinnedRepos.length > 0) {
    const readme = fs.readFileSync(README_PATH, "utf8");
    const updated = replaceSection(readme, "FEATURED_WORK", buildFeaturedWorkHtml(pinnedRepos));
    fs.writeFileSync(README_PATH, updated, "utf8");
    console.log(`Synced ${pinnedRepos.length} pinned repository card(s) into README.md.`);
  } else {
    console.log("No public pinned repositories found — keeping existing Featured Work cards.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
