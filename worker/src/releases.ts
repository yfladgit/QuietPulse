import { WORKER_VERSION } from "./billing";
import type { Env } from "./types";
import { resolveUpstreamRepo } from "./updates";

export interface ReleaseAssetSpec {
  contentType: string;
  maxBytes: number;
  isBinary: boolean;
  cacheTtlSec: number;
}

export const RELEASE_ASSET_WHITELIST: Readonly<Record<string, ReleaseAssetSpec>> = {
  "SHA256SUMS.txt": {
    contentType: "text/plain; charset=utf-8",
    maxBytes: 16 * 1024,
    isBinary: false,
    cacheTtlSec: 3600,
  },
  "qp-agent-linux-amd64": {
    contentType: "application/octet-stream",
    maxBytes: 16 * 1024 * 1024,
    isBinary: true,
    cacheTtlSec: 86400,
  },
  "qp-agent-linux-arm64": {
    contentType: "application/octet-stream",
    maxBytes: 16 * 1024 * 1024,
    isBinary: true,
    cacheTtlSec: 86400,
  },
  "qp-agent-linux-armv7": {
    contentType: "application/octet-stream",
    maxBytes: 16 * 1024 * 1024,
    isBinary: true,
    cacheTtlSec: 86400,
  },
  "qp-agent-freebsd-amd64": {
    contentType: "application/octet-stream",
    maxBytes: 16 * 1024 * 1024,
    isBinary: true,
    cacheTtlSec: 86400,
  },
  "qp-agent-freebsd-arm64": {
    contentType: "application/octet-stream",
    maxBytes: 16 * 1024 * 1024,
    isBinary: true,
    cacheTtlSec: 86400,
  },
};

const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 4;

export function isReleaseEdgeProxyEnabled(env: Env): boolean {
  const raw = (env.AGENT_RELEASE_EDGE_PROXY || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function isAllowedGitHubReleaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return (
      host === "github.com" ||
      host.endsWith(".github.com") ||
      host === "githubusercontent.com" ||
      host.endsWith(".githubusercontent.com")
    );
  } catch {
    return false;
  }
}

async function readBoundedBytes(resp: Response, maxBytes: number): Promise<Uint8Array | null> {
  const cl = Number.parseInt(resp.headers.get("Content-Length") || "", 10);
  if (Number.isFinite(cl) && cl > maxBytes) {
    try {
      await resp.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    return null;
  }

  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) return null;
    return new Uint8Array(ab);
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function fetchGitHubReleaseBounded(
  initialUrl: string,
  fetchFn: typeof fetch
): Promise<Response | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedGitHubReleaseUrl(currentUrl)) return null;
    const resp = await fetchFn(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": `QuietPulse/${WORKER_VERSION}`,
        Accept: "*/*",
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get("Location") || "";
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      if (!loc || hop === MAX_REDIRECT_HOPS) return null;
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }

    return resp;
  }
  return null;
}

function getDefaultEdgeCache(): Cache | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: Cache } };
    return g.caches?.default ?? null;
  } catch {
    return null;
  }
}

export interface ReleaseProxyDeps {
  fetchFn?: typeof fetch;
  cache?: Cache | null;
  versionOverride?: string;
}

/**
 * Serves `/releases/<file>` with static-assets-first precedence and optional
 * version-pinned GitHub Release edge-cache proxy when `AGENT_RELEASE_EDGE_PROXY=true`.
 * Zero D1 reads, zero D1 writes, strict 5-file whitelist, ELF/SHA256SUMS sanity checks.
 */
export async function handleReleaseAssetRequest(
  req: Request,
  pathname: string,
  method: string,
  env: Env,
  ctx?: ExecutionContext,
  deps: ReleaseProxyDeps = {}
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
    });
  }

  // 1. Static Assets ALWAYS take precedence (100% backward-compatible with local worker/public/releases/)
  let assetFallback: Response | null = null;
  if (env.ASSETS) {
    const assetResp = await env.ASSETS.fetch(req);
    if (assetResp.status === 200 || assetResp.status === 206 || assetResp.status === 304) {
      return assetResp;
    }
    assetFallback = assetResp;
  }

  // 2. If edge proxy is disabled, return the static 404 as before
  if (!isReleaseEdgeProxyEnabled(env)) {
    return assetFallback ?? new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  // 3. Enforce exact single-segment filename whitelist (blocks path traversal & SSRF)
  const prefix = "/releases/";
  if (!pathname.startsWith(prefix)) {
    return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const filename = pathname.slice(prefix.length);
  if (!filename || filename.includes("/") || !Object.prototype.hasOwnProperty.call(RELEASE_ASSET_WHITELIST, filename)) {
    return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const spec = RELEASE_ASSET_WHITELIST[filename];

  const repo = resolveUpstreamRepo(env);
  const ver = (deps.versionOverride || WORKER_VERSION).trim().replace(/^v/i, "");
  const tag = `v${ver}`;
  const cache = deps.cache !== undefined ? deps.cache : getDefaultEdgeCache();
  const cacheKey = new Request(`https://quietpulse-edge-cache.internal/releases/${repo}/${tag}/${filename}`, {
    method: "GET",
  });

  // 4. Edge Cache lookup (shared between GET and HEAD)
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit && hit.status === 200) {
        const hitHeaders = new Headers(hit.headers);
        hitHeaders.set("X-QuietPulse-Release-Source", "edge-cache");
        if (method === "HEAD") {
          try {
            await hit.body?.cancel();
          } catch {
            // ignore
          }
          return new Response(null, { status: 200, headers: hitHeaders });
        }
        return new Response(hit.body, { status: 200, headers: hitHeaders });
      }
    } catch {
      // ignore cache errors and fall through to origin fetch
    }
  }

  // 5. Upstream fetch from validated GitHub Release pinned to v${WORKER_VERSION}
  const upstreamUrl = `https://github.com/${repo}/releases/download/${tag}/${filename}`;
  const fetchFn = deps.fetchFn ?? fetch;
  let upstreamResp: Response | null;
  try {
    upstreamResp = await fetchGitHubReleaseBounded(upstreamUrl, fetchFn);
  } catch {
    return new Response("Upstream release fetch timed out", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }

  if (!upstreamResp) {
    return new Response("Upstream release redirect rejected", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }

  if (upstreamResp.status !== 200) {
    try {
      await upstreamResp.body?.cancel();
    } catch {
      // ignore
    }
    return new Response("Release asset unavailable", {
      status: upstreamResp.status === 404 ? 404 : 502,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const bytes = await readBoundedBytes(upstreamResp, spec.maxBytes);
  if (!bytes || bytes.byteLength === 0) {
    return new Response("Release asset size invalid", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }

  // 6. Content integrity validation before caching or serving
  if (spec.isBinary) {
    if (
      bytes.byteLength < 64 ||
      bytes[0] !== 0x7f ||
      bytes[1] !== 0x45 ||
      bytes[2] !== 0x4c ||
      bytes[3] !== 0x46
    ) {
      return new Response("Upstream binary failed ELF validation", {
        status: 502,
        headers: { "Cache-Control": "no-store" },
      });
    }
  } else {
    const text = new TextDecoder().decode(bytes);
    if (!/^[0-9a-f]{64}\s+\*?\S+/im.test(text)) {
      return new Response("Upstream SHA256SUMS.txt format invalid", {
        status: 502,
        headers: { "Cache-Control": "no-store" },
      });
    }
  }

  const headers = new Headers({
    "Content-Type": spec.contentType,
    "Content-Length": String(bytes.byteLength),
    "Cache-Control": spec.isBinary
      ? `public, max-age=${spec.cacheTtlSec}, immutable`
      : `public, max-age=${spec.cacheTtlSec}`,
    "X-QuietPulse-Release-Source": "edge-proxy",
    "X-QuietPulse-Release-Tag": tag,
  });

  if (cache) {
    const cacheable = new Response(bytes.slice().buffer, { status: 200, headers });
    const putPromise = cache.put(cacheKey, cacheable).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(bytes.buffer as ArrayBuffer, { status: 200, headers });
}
