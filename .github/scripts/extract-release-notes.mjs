#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const tagArg = (process.argv[2] || "").trim();
const outPathArg = (process.argv[3] || "").trim();
const changelogPath = resolve(process.argv[4] || "CHANGELOG.md");

if (!tagArg || !outPathArg) {
  console.error(
    "Usage: node .github/scripts/extract-release-notes.mjs <tag> <output-file> [changelog-path]"
  );
  process.exit(1);
}

const normalizedTarget = tagArg.replace(/^v/i, "").toLowerCase();
const rawRepo = (process.env.GITHUB_REPOSITORY || "yfladgit/QuietPulse").trim();
const repo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(rawRepo)
  ? rawRepo
  : "yfladgit/QuietPulse";

function extractSectionFromChangelog(markdown, targetVersion) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headingRe =
    /^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$)/i;

  let capturing = false;
  let inCodeFence = false;
  const bodyLines = [];

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
    }

    if (!inCodeFence) {
      const m = headingRe.exec(line);
      if (m) {
        if (capturing) break;
        if (m[1].toLowerCase() === targetVersion) {
          capturing = true;
          continue;
        }
      } else if (capturing && /^##\s+/.test(line)) {
        break;
      }
    }

    if (capturing) {
      bodyLines.push(line);
    }
  }

  return bodyLines.join("\n").trim();
}

function listVersionTags() {
  try {
    const out = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function findPreviousTag(currentTag, tags) {
  const idx = tags.indexOf(currentTag);
  if (idx >= 0) {
    return tags[idx + 1] || "";
  }
  return tags[0] || "";
}

function buildFallbackFromGitLog(currentTag, prevTag, tags) {
  const headRef = tags.includes(currentTag) ? currentTag : "HEAD";
  const range = prevTag ? `${prevTag}..${headRef}` : headRef;
  try {
    const out = execFileSync("git", ["log", range, "--format=%s"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const allSubjects = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const filtered = allSubjects.filter((s) => !/^chore\(release\):/i.test(s));
    const items = filtered.length > 0 ? filtered : allSubjects;
    if (items.length > 0) {
      return `### 本次更新\n${items.map((s) => `- ${s}`).join("\n")}`;
    }
  } catch {
    // Ignore git log failures and fall back to minimal note
  }
  return `### 本次更新\n- 发布 ${currentTag} 版本。`;
}

const tags = listVersionTags();
const prevTag = findPreviousTag(tagArg, tags);

let body = "";
let source = "fallback";
if (existsSync(changelogPath)) {
  const content = readFileSync(changelogPath, "utf8");
  body = extractSectionFromChangelog(content, normalizedTarget);
  if (body) {
    source = "CHANGELOG.md";
  }
}

if (!body) {
  body = buildFallbackFromGitLog(tagArg, prevTag, tags);
}

if (prevTag && !/\*\*Full Changelog\*\*:/i.test(body)) {
  body += `\n\n**Full Changelog**: https://github.com/${repo}/compare/${prevTag}...${tagArg}`;
}

const outPath = resolve(outPathArg);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${body.trimEnd()}\n`, "utf8");

console.log(
  `[extract-release-notes] tag=${tagArg} prev=${prevTag || "none"} source=${source} -> ${outPath}`
);
