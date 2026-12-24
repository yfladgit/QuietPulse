import { WORKER_VERSION } from "./billing";
import type { Env } from "./types";

export const DEFAULT_UPSTREAM_REPO = "yfladgit/QuietPulse";
export const PROJECT_DOCS_URL = "https://yfladgit.github.io/QuietPulse/";
export const PROJECT_LICENSE = "MIT";

const UPDATE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min Isolate memory cache (zero D1 reads/writes)
const FORCE_MIN_INTERVAL_MS = 10 * 1000; // Gentle anti-double-click guard
const GITHUB_FETCH_TIMEOUT_MS = 5000;

export interface ProjectMeta {
  update_check_enabled: boolean;
  repo: string;
  repo_url: string;
  releases_url: string;
  docs_url: string;
  license: string;
}

export interface UpdateCheckResult {
  ok: boolean;
  enabled: boolean;
  repo: string;
  repo_url: string;
  releases_url: string;
  docs_url: string;
  current_version: string;
  latest_version: string;
  latest_tag: string;
  update_available: boolean;
  published_at: string;
  release_url: string;
  release_name: string;
  summary_lines: string[];
  checked_at: number;
  cached: boolean;
  error?: string;
}

interface CacheEntry {
  expiresAtMs: number;
  fetchedAtMs: number;
  result: UpdateCheckResult;
}

const isolateUpdateCache = new Map<string, CacheEntry>();

export function resetUpdateCheckCache(): void {
  isolateUpdateCache.clear();
}

export function isUpdateCheckEnabled(env: Env): boolean {
  const raw = (env.UPDATE_CHECK_ENABLED || "").trim().toLowerCase();
  if (!raw) return true;
  return !["0", "false", "no", "off", "disabled"].includes(raw);
}

export function resolveUpstreamRepo(env: Env): string {
  const raw = (env.UPDATE_CHECK_REPO || "").trim();
  if (!raw) return DEFAULT_UPSTREAM_REPO;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(raw)) {
    return DEFAULT_UPSTREAM_REPO;
  }
  if (raw.includes("..")) return DEFAULT_UPSTREAM_REPO;
  return raw;
}

export function getProjectMeta(env: Env): ProjectMeta {
  const repo = resolveUpstreamRepo(env);
  const repoUrl = `https://github.com/${repo}`;
  return {
    update_check_enabled: isUpdateCheckEnabled(env),
    repo,
    repo_url: repoUrl,
    releases_url: `${repoUrl}/releases`,
    docs_url: PROJECT_DOCS_URL,
    license: PROJECT_LICENSE,
  };
}

export function isStableSemverTag(tag: string): boolean {
  return /^v?\d+\.\d+\.\d+$/.test((tag || "").trim());
}

export function normalizeSemver(tag: string): string {
  return (tag || "").trim().replace(/^v/i, "");
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeSemver(a)
    .split(".")
    .map((x) => Number.parseInt(x, 10) || 0);
  const pb = normalizeSemver(b)
    .split(".")
    .map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function decodeHtmlEntities(raw: string): string {
  return (raw || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/**
 * Extracts concise plain-text release highlight lines from untrusted Markdown or Atom HTML content.
 * Strips HTML tags and markdown noise; frontend MUST still render via textContent only.
 */
export function sanitizeReleaseNotesSummary(
  rawBody: string,
  maxLines = 5,
  maxLineChars = 140
): string[] {
  if (!rawBody || typeof rawBody !== "string") return [];
  const normalized = rawBody
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const out: string[] = [];
  for (const rawLine of normalized.split(/\r?\n/)) {
    let line = decodeHtmlEntities(rawLine.trim());
    if (!line) continue;
    line = line
      .replace(/<[^>]*>/g, "")
      .replace(/^#+\s*/, "")
      .replace(/^[-*+]\s+/, "• ")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (
      !line ||
      /^what'?s changed$/i.test(line) ||
      /^new contributors$/i.test(line) ||
      /^full changelog:/i.test(line) ||
      /^no content\.?$/i.test(line)
    ) {
      continue;
    }
    if (line.length > maxLineChars) {
      line = `${line.slice(0, maxLineChars - 1)}…`;
    }
    out.push(line);
    if (out.length >= maxLines) break;
  }
  return out;
}

/**
 * Parses a GitHub `releases.atom` entry matching `targetTag` without any XML library.
 */
export function parseAtomReleaseEntry(
  atomXml: string,
  repo: string,
  targetTag: string
): { published_at: string; release_name: string; summary_lines: string[] } | null {
  if (!atomXml || typeof atomXml !== "string") return null;
  const targetHref = `https://github.com/${repo}/releases/tag/${encodeURIComponent(targetTag)}`;
  const rawHref = `https://github.com/${repo}/releases/tag/${targetTag}`;
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(atomXml)) !== null) {
    const block = match[1];
    const hasLink =
      block.includes(`href="${targetHref}"`) ||
      block.includes(`href="${rawHref}"`) ||
      block.includes(`/${targetTag}</id>`);
    if (!hasLink) continue;

    const updatedMatch = /<updated>([^<]+)<\/updated>/i.exec(block);
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    const contentMatch = /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block);

    const publishedAt = updatedMatch ? updatedMatch[1].trim().slice(0, 32) : "";
    const releaseName = titleMatch
      ? decodeHtmlEntities(titleMatch[1]).replace(/<[^>]*>/g, "").trim().slice(0, 120)
      : targetTag;
    const rawContent = contentMatch ? decodeHtmlEntities(contentMatch[1]) : "";
    const summaryLines = sanitizeReleaseNotesSummary(rawContent);
    return { published_at: publishedAt, release_name: releaseName || targetTag, summary_lines: summaryLines };
  }
  return null;
}

/**
 * Extracts and strictly validates the latest stable tag from GitHub's `releases/latest` 302 Location header.
 */
export function extractLatestTagFromLocation(location: string, repo: string): string {
  const trimmed = (location || "").trim();
  const prefixes = [
    `https://github.com/${repo}/releases/tag/`,
    `/${repo}/releases/tag/`,
  ];
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).split(/[?#]/)[0];
      try {
        return decodeURIComponent(rest).trim();
      } catch {
        return rest.trim();
      }
    }
  }
  return "";
}

export interface CheckUpstreamOptions {
  force?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

/**
 * Queries GitHub's public web release redirect (`github.com/<repo>/releases/latest`, redirect:"manual")
 * plus best-effort `releases.atom` metadata anonymously from the Cloudflare Worker edge.
 *
 * Why github.com instead of api.github.com?
 * - Cloudflare Workers share egress IPs; `api.github.com` enforces a 60 req/hr per-IP anonymous cap
 *   that routinely returns HTTP 403 on shared edge nodes.
 * - `github.com/<repo>/releases/latest` returns a lightweight 302 Location pointing directly to the
 *   authoritative latest non-draft, non-prerelease tag with zero API rate-limit quota, and
 *   `releases.atom` supplies publish date & release notes without requiring any GitHub token.
 */
export async function readBoundedPrefixText(
  resp: Response,
  maxBytes = 64 * 1024
): Promise<string> {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (totalBytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - totalBytes;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already closed/cancelled
      }
    }
    if (chunks.length === 0) return "";
    if (chunks.length === 1) return new TextDecoder().decode(chunks[0]);
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await resp.text();
  return text.slice(0, maxBytes);
}

export async function checkUpstreamRelease(
  env: Env,
  opts: CheckUpstreamOptions = {}
): Promise<UpdateCheckResult> {
  const meta = getProjectMeta(env);
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (!meta.update_check_enabled) {
    return {
      ok: true,
      enabled: false,
      repo: meta.repo,
      repo_url: meta.repo_url,
      releases_url: meta.releases_url,
      docs_url: meta.docs_url,
      current_version: WORKER_VERSION,
      latest_version: WORKER_VERSION,
      latest_tag: `v${WORKER_VERSION}`,
      update_available: false,
      published_at: "",
      release_url: meta.releases_url,
      release_name: "",
      summary_lines: [],
      checked_at: nowSec,
      cached: false,
    };
  }

  const cached = isolateUpdateCache.get(meta.repo);
  if (cached) {
    const withinNormalTtl = nowMs < cached.expiresAtMs;
    const withinForceCooldown = nowMs - cached.fetchedAtMs < FORCE_MIN_INTERVAL_MS;
    if ((!opts.force && withinNormalTtl) || (opts.force && withinForceCooldown)) {
      return { ...cached.result, cached: true };
    }
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const latestUrl = `https://github.com/${meta.repo}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS);

  try {
    // Step 1: Authoritative latest stable tag via lightweight 302 Location (never follows untrusted redirects)
    const headResp = await doFetch(latestUrl, {
      method: "GET",
      headers: {
        Accept: "text/html",
        "User-Agent": "QuietPulse-UpdateCheck",
      },
      redirect: "manual",
      signal: controller.signal,
    });

    if (headResp.status < 300 || headResp.status >= 400) {
      return {
        ok: false,
        enabled: true,
        repo: meta.repo,
        repo_url: meta.repo_url,
        releases_url: meta.releases_url,
        docs_url: meta.docs_url,
        current_version: WORKER_VERSION,
        latest_version: "",
        latest_tag: "",
        update_available: false,
        published_at: "",
        release_url: meta.releases_url,
        release_name: "",
        summary_lines: [],
        checked_at: nowSec,
        cached: false,
        error: `GitHub Releases 返回 HTTP ${headResp.status}`,
      };
    }

    const loc = headResp.headers.get("location") || "";
    const tagName = extractLatestTagFromLocation(loc, meta.repo);
    if (!tagName || !isStableSemverTag(tagName)) {
      return {
        ok: false,
        enabled: true,
        repo: meta.repo,
        repo_url: meta.repo_url,
        releases_url: meta.releases_url,
        docs_url: meta.docs_url,
        current_version: WORKER_VERSION,
        latest_version: "",
        latest_tag: tagName,
        update_available: false,
        published_at: "",
        release_url: meta.releases_url,
        release_name: "",
        summary_lines: [],
        checked_at: nowSec,
        cached: false,
        error: "上游未返回有效的正式稳定版 SemVer Release",
      };
    }

    // Step 2: Best-effort publish date & release notes from public releases.atom (zero API rate limit)
    let publishedAt = "";
    let releaseName = tagName;
    let summaryLines: string[] = [];
    try {
      const atomResp = await doFetch(`https://github.com/${meta.repo}/releases.atom`, {
        method: "GET",
        headers: {
          Accept: "application/atom+xml, application/xml;q=0.9, text/xml;q=0.8",
          "User-Agent": "QuietPulse-UpdateCheck",
        },
        redirect: "manual",
        signal: controller.signal,
      });
      if (atomResp.ok) {
        const xml = await readBoundedPrefixText(atomResp, 64 * 1024);
        const entry = parseAtomReleaseEntry(xml, meta.repo, tagName);
        if (entry) {
          publishedAt = entry.published_at;
          releaseName = entry.release_name;
          summaryLines = entry.summary_lines;
        }
      }
    } catch {
      // Enrichment is strictly best-effort; authoritative tag from Step 1 is already verified
    }

    const latestVersion = normalizeSemver(tagName);
    const updateAvailable = compareSemver(latestVersion, WORKER_VERSION) > 0;
    const releaseUrl = `https://github.com/${meta.repo}/releases/tag/${encodeURIComponent(tagName)}`;

    const result: UpdateCheckResult = {
      ok: true,
      enabled: true,
      repo: meta.repo,
      repo_url: meta.repo_url,
      releases_url: meta.releases_url,
      docs_url: meta.docs_url,
      current_version: WORKER_VERSION,
      latest_version: latestVersion,
      latest_tag: tagName,
      update_available: updateAvailable,
      published_at: publishedAt,
      release_url: releaseUrl,
      release_name: releaseName,
      summary_lines: summaryLines,
      checked_at: nowSec,
      cached: false,
    };

    isolateUpdateCache.set(meta.repo, {
      expiresAtMs: nowMs + UPDATE_CACHE_TTL_MS,
      fetchedAtMs: nowMs,
      result,
    });
    return result;
  } catch (err) {
    const msg =
      err instanceof Error && err.name === "AbortError"
        ? "连接 GitHub Releases 超时 (5s)"
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      ok: false,
      enabled: true,
      repo: meta.repo,
      repo_url: meta.repo_url,
      releases_url: meta.releases_url,
      docs_url: meta.docs_url,
      current_version: WORKER_VERSION,
      latest_version: "",
      latest_tag: "",
      update_available: false,
      published_at: "",
      release_url: meta.releases_url,
      release_name: "",
      summary_lines: [],
      checked_at: nowSec,
      cached: false,
      error: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}
