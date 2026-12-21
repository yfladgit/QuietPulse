import { WORKER_VERSION } from "./billing";
import type { Env } from "./types";

export const DEFAULT_UPSTREAM_REPO = "yfladgit/QuietPulse";
export const PROJECT_DOCS_URL = "https://yfladgit.github.io/QuietPulse/";
export const PROJECT_LICENSE = "MIT";

const UPDATE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min Isolate memory cache (zero D1 reads/writes)
const FORCE_MIN_INTERVAL_MS = 15 * 1000; // Prevent accidental rapid double-clicks hitting GitHub 60/hr limit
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

/**
 * Extracts concise plain-text release highlight lines from untrusted Markdown release notes.
 * Strips HTML tags and markdown noise; frontend MUST still render via textContent only.
 */
export function sanitizeReleaseNotesSummary(
  rawBody: string,
  maxLines = 5,
  maxLineChars = 140
): string[] {
  if (!rawBody || typeof rawBody !== "string") return [];
  const out: string[] = [];
  for (const rawLine of rawBody.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    // Strip HTML tags & markdown headings/decorators
    line = line
      .replace(/<[^>]*>/g, "")
      .replace(/^#+\s*/, "")
      .replace(/^[-*+]\s+/, "• ")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (!line || /^what'?s changed$/i.test(line) || /^full changelog:/i.test(line)) {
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

function resolveSafeReleaseUrl(rawUrl: unknown, repo: string, tag: string): string {
  const fallback = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  if (typeof rawUrl !== "string") return fallback;
  const trimmed = rawUrl.trim();
  const expectedPrefix = `https://github.com/${repo}/releases/`;
  if (trimmed.startsWith(expectedPrefix) && trimmed.length <= 256) {
    return trimmed;
  }
  return fallback;
}

export interface CheckUpstreamOptions {
  force?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

/**
 * Queries GitHub Releases `/releases/latest` anonymously from the Cloudflare Worker edge.
 * - Zero instance identifiers, hostnames, server counts, or user metadata sent.
 * - Strictly pinned to `api.github.com/repos/<validated owner/repo>/releases/latest`.
 * - Cached in Worker Isolate memory for 10 minutes (zero D1 reads or writes).
 */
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
  const apiUrl = `https://api.github.com/repos/${meta.repo}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS);

  try {
    const resp = await doFetch(apiUrl, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "QuietPulse-UpdateCheck",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
      signal: controller.signal,
    });

    if (resp.status >= 300 && resp.status < 400) {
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
        error: `上游接口返回重定向 (HTTP ${resp.status})，已按安全策略拒绝跟随`,
      };
    }

    if (!resp.ok) {
      const hint =
        resp.status === 403 || resp.status === 429
          ? `GitHub API 匿名限流 (HTTP ${resp.status})，请稍后重试`
          : `GitHub API 返回 HTTP ${resp.status}`;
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
        error: hint,
      };
    }

    const payload = (await resp.json()) as {
      tag_name?: unknown;
      name?: unknown;
      draft?: unknown;
      prerelease?: unknown;
      published_at?: unknown;
      html_url?: unknown;
      body?: unknown;
    };

    const tagName = typeof payload.tag_name === "string" ? payload.tag_name.trim() : "";
    if (
      payload.draft === true ||
      payload.prerelease === true ||
      !isStableSemverTag(tagName)
    ) {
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

    const latestVersion = normalizeSemver(tagName);
    const updateAvailable = compareSemver(latestVersion, WORKER_VERSION) > 0;
    const publishedAt =
      typeof payload.published_at === "string" ? payload.published_at.trim().slice(0, 32) : "";
    const releaseName =
      typeof payload.name === "string" ? payload.name.trim().slice(0, 120) : tagName;
    const releaseUrl = resolveSafeReleaseUrl(payload.html_url, meta.repo, tagName);
    const summaryLines = sanitizeReleaseNotesSummary(
      typeof payload.body === "string" ? payload.body : ""
    );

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
        ? "连接 GitHub Releases API 超时 (5s)"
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
