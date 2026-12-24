/**
 * Shared zero-dependency deployment, verification & smoke-check library for QuietPulse.
 * Used by setup.mjs, upgrade.mjs, predeploy-check.mjs, smoke-check.mjs, and core.test.mjs.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

export const DEFAULT_REPO_SLUG = "yfladgit/QuietPulse";
export const REQUIRED_LINUX_BINARIES = [
  "qp-agent-linux-amd64",
  "qp-agent-linux-arm64",
];
export const OPTIONAL_FREEBSD_BINARIES = [
  "qp-agent-freebsd-amd64",
  "qp-agent-freebsd-arm64",
];

const ELF_EXPECTED_MACHINE = {
  "qp-agent-linux-amd64": 62, // EM_X86_64
  "qp-agent-linux-arm64": 183, // EM_AARCH64
  "qp-agent-freebsd-amd64": 62,
  "qp-agent-freebsd-arm64": 183,
};

/**
 * Strips `//` line comments and `/* ... *\/` block comments + trailing commas from JSONC
 * while preserving `https://...` and comment-like substrings inside JSON string literals.
 */
export function parseJsoncText(raw) {
  let out = "";
  let inStr = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] || "";

    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }

    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 1;
      continue;
    }

    out += ch;
  }

  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

export function isPlaceholderDatabaseId(dbId) {
  const trimmed = typeof dbId === "string" ? dbId.trim() : "";
  if (!trimmed) return true;
  return /YOUR_D1_DATABASE_ID|REPLACE_WITH_YOUR|<[^>]+>/i.test(trimmed);
}

export function isTruthyVar(val) {
  const s = typeof val === "string" ? val.trim().toLowerCase() : "";
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

export function extractWranglerUpgradeMeta(jsoncRaw) {
  const parsed = parseJsoncText(jsoncRaw);
  const d1 = Array.isArray(parsed?.d1_databases) ? parsed.d1_databases[0] : null;
  const dbName =
    typeof d1?.database_name === "string" && d1.database_name.trim()
      ? d1.database_name.trim()
      : "quietpulse-db";
  const dbId = typeof d1?.database_id === "string" ? d1.database_id.trim() : "";
  const releaseBase =
    typeof parsed?.vars?.AGENT_RELEASE_BASE_URL === "string"
      ? parsed.vars.AGENT_RELEASE_BASE_URL.trim()
      : "";
  const edgeProxy = isTruthyVar(parsed?.vars?.AGENT_RELEASE_EDGE_PROXY);
  const routes = Array.isArray(parsed?.routes) ? parsed.routes : [];
  let customDomain = "";
  for (const r of routes) {
    const p = typeof r === "string" ? r.trim() : typeof r?.pattern === "string" ? r.pattern.trim() : "";
    if (p && !/example\.com$/i.test(p) && !p.includes("*")) {
      customDomain = p.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      break;
    }
  }
  const rawRepo =
    typeof parsed?.vars?.UPDATE_CHECK_REPO === "string" ? parsed.vars.UPDATE_CHECK_REPO.trim() : "";
  const repoSlug =
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(rawRepo) &&
    !rawRepo.includes("..")
      ? rawRepo
      : DEFAULT_REPO_SLUG;

  return { dbName, dbId, releaseBase, edgeProxy, customDomain, repoSlug };
}

export function parseSha256Sums(sumsText) {
  const map = new Map();
  for (const line of (sumsText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(trimmed);
    if (m) {
      const file = m[2].split("/").pop();
      map.set(file, m[1].toLowerCase());
    }
  }
  return map;
}

export function validateElfBinary(buf, binName) {
  if (!buf || buf.length < 64) {
    return { ok: false, reason: `${binName} 长度不足 64 字节` };
  }
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    return { ok: false, reason: `${binName} 不是合法的 ELF 可执行文件` };
  }
  if (buf[4] !== 2 || buf[5] !== 1) {
    return { ok: false, reason: `${binName} 不是 64 位小端 ELF64 二进制` };
  }
  const expectedMachine = ELF_EXPECTED_MACHINE[binName];
  if (expectedMachine) {
    const actualMachine = buf.readUInt16LE(18);
    if (actualMachine !== expectedMachine) {
      return {
        ok: false,
        reason: `${binName} ELF e_machine 不匹配 (expected ${expectedMachine}, got ${actualMachine})`,
      };
    }
  }
  return { ok: true, reason: "" };
}

function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy
  );
}

function fetchViaCurlFallback(url, timeoutSec = 45) {
  const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  const res = spawnSync(
    curlBin,
    [
      "-fsSL",
      "--retry",
      "4",
      "--retry-delay",
      "2",
      "--retry-all-errors",
      "--max-time",
      String(timeoutSec),
      url,
    ],
    { encoding: null, maxBuffer: 24 * 1024 * 1024 }
  );
  if (res.error || res.status !== 0 || !res.stdout || res.stdout.length === 0) {
    return null;
  }
  return Buffer.from(res.stdout);
}

export async function fetchBufferWithRetry(
  url,
  { retries = 4, timeoutMs = 45000, label = url, fetchFn = fetch } = {}
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetchFn(url, {
        headers: { "User-Agent": "QuietPulse-Deploy/1.5.1" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.ok) {
        return Buffer.from(await resp.arrayBuffer());
      }
      if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
        throw new Error(`HTTP ${resp.status} (${label})`);
      }
      lastErr = new Error(`HTTP ${resp.status} (${label})`);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      // On first network failure under proxy env, try curl (which honors system/env proxies)
      if (attempt === 1 && hasProxyEnv() && fetchFn === fetch) {
        const curlBuf = fetchViaCurlFallback(url, Math.ceil(timeoutMs / 1000));
        if (curlBuf) return curlBuf;
      }
      if (/^HTTP 4\d\d\b/.test(lastErr.message) && !/^HTTP 429\b/.test(lastErr.message)) {
        throw lastErr;
      }
    }

    if (attempt < retries) {
      const waitMs = Math.min(8000, 1200 * 2 ** (attempt - 1));
      console.log(`  ↻ 拉取 ${label} 第 ${attempt}/${retries} 次失败，${waitMs}ms 后重试...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  // Final curl fallback when native fetch fails (e.g. TLS reset on CDN)
  if (fetchFn === fetch) {
    const curlBuf = fetchViaCurlFallback(url, Math.ceil(timeoutMs / 1000));
    if (curlBuf) return curlBuf;
  }
  throw lastErr || new Error(`拉取失败: ${label}`);
}

function writeFileAtomic(destPath, content) {
  const tmpPath = `${destPath}.tmp.${process.pid}`;
  try {
    writeFileSync(tmpPath, content);
    renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export async function downloadAndVerifyBinaries({
  workerRoot,
  tag = "",
  repoSlug = DEFAULT_REPO_SLUG,
  dryRun = false,
  fetchFn = fetch,
}) {
  const baseUrl = tag
    ? `https://github.com/${repoSlug}/releases/download/${tag}`
    : `https://github.com/${repoSlug}/releases/latest/download`;
  const relDir = resolve(workerRoot, "public", "releases");

  if (dryRun) {
    console.log(`[dry-run] Download & verify Linux/FreeBSD qp-agent from ${baseUrl} -> ${relDir}`);
    return { count: 0, baseUrl };
  }

  mkdirSync(relDir, { recursive: true });
  console.log(`\n[QuietPulse] 正在拉取并校验预编译 Agent 二进制 (${baseUrl}) ...`);

  const sumsBuf = await fetchBufferWithRetry(`${baseUrl}/SHA256SUMS.txt`, {
    label: "SHA256SUMS.txt",
    timeoutMs: 25000,
    fetchFn,
  });
  // Normalize to LF-only UTF-8 without BOM
  const sumsText = sumsBuf
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  const sumsMap = parseSha256Sums(sumsText);
  if (sumsMap.size === 0) {
    throw new Error("SHA256SUMS.txt 中未解析到任何有效 64 位 SHA-256 哈希");
  }

  let verifiedCount = 0;

  const ensureBinary = async (binName, optional) => {
    const expectedHash = sumsMap.get(binName);
    const destPath = resolve(relDir, binName);
    if (!expectedHash) {
      if (optional) return;
      throw new Error(`SHA256SUMS.txt 中未找到 ${binName} 的有效校验值`);
    }

    // Idempotent resume: if local file already exists and passes ELF64 + SHA-256, reuse immediately
    if (existsSync(destPath)) {
      const existingBuf = readFileSync(destPath);
      const existingElf = validateElfBinary(existingBuf, binName);
      if (
        existingElf.ok &&
        createHash("sha256").update(existingBuf).digest("hex").toLowerCase() === expectedHash
      ) {
        verifiedCount++;
        console.log(`  ✓ ${binName} (本地校验已一致，跳过重复下载 · ${expectedHash.slice(0, 12)}...)`);
        return;
      }
    }

    let buf;
    try {
      buf = await fetchBufferWithRetry(`${baseUrl}/${binName}`, {
        label: binName,
        retries: 4,
        fetchFn,
      });
    } catch (err) {
      if (optional && /HTTP 404\b/.test(String(err))) {
        rmSync(destPath, { force: true });
        console.log(`  - 跳过可选平台 ${binName}（当前 Release 未提供）`);
        return;
      }
      throw err;
    }

    const elfCheck = validateElfBinary(buf, binName);
    if (!elfCheck.ok) throw new Error(elfCheck.reason);

    const actualHash = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(
        `${binName} SHA-256 校验不匹配 (expected ${expectedHash}, got ${actualHash})`
      );
    }
    writeFileAtomic(destPath, buf);
    verifiedCount++;
    console.log(`  ✓ ${binName} (${buf.length} B · ${actualHash.slice(0, 12)}...)`);
  };

  for (const binName of REQUIRED_LINUX_BINARIES) {
    await ensureBinary(binName, false);
  }
  for (const optBin of OPTIONAL_FREEBSD_BINARIES) {
    await ensureBinary(optBin, true);
  }

  writeFileAtomic(resolve(relDir, "SHA256SUMS.txt"), Buffer.from(sumsText, "utf8"));
  return { count: verifiedCount, baseUrl };
}

export function checkStaticReleaseAssets({ workerRoot, jsoncRaw }) {
  const meta = extractWranglerUpgradeMeta(jsoncRaw);
  if (meta.releaseBase) {
    return { ok: true, mode: "external", missing: [], mismatched: [], sumsCount: 0, meta };
  }
  if (meta.edgeProxy) {
    return { ok: true, mode: "edge_proxy", missing: [], mismatched: [], sumsCount: 0, meta };
  }

  const relDir = resolve(workerRoot, "public", "releases");
  const sumsPath = resolve(relDir, "SHA256SUMS.txt");
  const missing = [];
  const mismatched = [];

  if (!existsSync(sumsPath)) {
    missing.push("SHA256SUMS.txt");
    for (const bin of REQUIRED_LINUX_BINARIES) {
      if (!existsSync(resolve(relDir, bin))) missing.push(bin);
    }
    return { ok: false, mode: "static", missing, mismatched, sumsCount: 0, meta };
  }

  const sumsMap = parseSha256Sums(readFileSync(sumsPath, "utf8"));
  if (sumsMap.size === 0) {
    return {
      ok: false,
      mode: "static",
      missing: [],
      mismatched: ["SHA256SUMS.txt (empty/invalid)"],
      sumsCount: 0,
      meta,
    };
  }

  for (const bin of REQUIRED_LINUX_BINARIES) {
    const p = resolve(relDir, bin);
    if (!existsSync(p)) {
      missing.push(bin);
      continue;
    }
    const expected = sumsMap.get(bin);
    const buf = readFileSync(p);
    const elf = validateElfBinary(buf, bin);
    if (!elf.ok) {
      mismatched.push(`${bin} (${elf.reason})`);
      continue;
    }
    const actual = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (!expected || actual !== expected) {
      mismatched.push(`${bin} (SHA-256 mismatch)`);
    }
  }

  for (const optBin of OPTIONAL_FREEBSD_BINARIES) {
    const p = resolve(relDir, optBin);
    if (!existsSync(p)) continue;
    const expected = sumsMap.get(optBin);
    const buf = readFileSync(p);
    const elf = validateElfBinary(buf, optBin);
    if (!elf.ok) {
      mismatched.push(`${optBin} (${elf.reason})`);
      continue;
    }
    const actual = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (!expected || actual !== expected) {
      mismatched.push(`${optBin} (SHA-256 mismatch)`);
    }
  }

  return {
    ok: missing.length === 0 && mismatched.length === 0,
    mode: "static",
    missing,
    mismatched,
    sumsCount: sumsMap.size,
    meta,
  };
}

/**
 * Runs local node_modules/wrangler directly via `process.execPath` when available
 * (avoids npx overhead & Windows shell quoting pitfalls), falling back to npx.
 */
export function runWranglerSync(workerRoot, wranglerArgs, { dryRun = false, input, capture = false } = {}) {
  const localBin = resolve(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
  const useLocal = existsSync(localBin);
  const cmd = useLocal ? process.execPath : "npx";
  const args = useLocal ? [localBin, ...wranglerArgs] : ["wrangler", ...wranglerArgs];
  const display = `wrangler ${wranglerArgs.join(" ")}`;

  if (dryRun) {
    console.log(`[dry-run] (${workerRoot}) $ ${display}`);
    return { status: 0, stdout: "", stderr: "" };
  }

  console.log(`\n[QuietPulse] $ ${display}`);
  const res = spawnSync(cmd, args, {
    cwd: workerRoot,
    input,
    encoding: capture ? "utf8" : undefined,
    stdio: capture ? ["pipe", "pipe", "pipe"] : input !== undefined ? ["pipe", "inherit", "inherit"] : "inherit",
    shell: !useLocal && process.platform === "win32",
  });
  if (res.status !== 0) {
    const errMsg = capture && res.stderr ? `\n${res.stderr.trim()}` : "";
    throw new Error(`命令执行失败 (exit ${res.status ?? 1}): ${display}${errMsg}`);
  }
  return res;
}

export function runNodeScriptSync(workerRoot, scriptRelPath, scriptArgs = [], { dryRun = false } = {}) {
  const scriptPath = resolve(workerRoot, scriptRelPath);
  const display = `node ${scriptRelPath}${scriptArgs.length ? " " + scriptArgs.join(" ") : ""}`;
  if (dryRun) {
    console.log(`[dry-run] (${workerRoot}) $ ${display}`);
    return;
  }
  console.log(`\n[QuietPulse] $ ${display}`);
  const res = spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
    cwd: workerRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (exit ${res.status ?? 1}): ${display}`);
  }
}

export async function runProductionSmokeCheck({
  baseUrl,
  workerRoot = "",
  skipReleases = false,
  redactDomain = false,
  fetchFn = fetch,
}) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const displayBase = redactDomain ? "https://<prod-domain>" : cleanBase;
  const results = [];

  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${name} :: ${detail}`);
  };

  const smokeFetch = async (url, init = {}) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await fetchFn(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
          ...init,
        });
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    throw lastErr;
  };

  const drainBody = async (resp) => {
    try {
      await resp.body?.cancel();
    } catch {
      // ignore
    }
  };

  console.log(`\n[QuietPulse Smoke] 正在验收生产站点 ${displayBase} ...`);

  // 1. GET / security headers
  {
    const r = await smokeFetch(`${cleanBase}/`);
    const xfo = r.headers.get("X-Frame-Options") || "";
    const xcto = r.headers.get("X-Content-Type-Options") || "";
    const rp = r.headers.get("Referrer-Policy") || "";
    const csp = r.headers.get("Content-Security-Policy") || "";
    await drainBody(r);
    const ok =
      r.status === 200 &&
      xfo === "DENY" &&
      xcto === "nosniff" &&
      rp === "no-referrer" &&
      csp.includes("script-src 'self'");
    record(
      "GET / security headers",
      ok,
      `status=${r.status}, XFO=${xfo}, XCTO=${xcto}, RP=${rp}, CSP_self=${csp.includes("script-src 'self'")}`
    );
  }

  // 2. GET /api/v1/auth/check
  {
    const r = await smokeFetch(`${cleanBase}/api/v1/auth/check`);
    const cc = r.headers.get("Cache-Control") || "";
    let j = null;
    try {
      j = await r.json();
    } catch {
      j = null;
    }
    const ok =
      r.status === 200 &&
      cc.includes("no-store") &&
      j?.password_configured === true &&
      j?.default_dev_password === false &&
      j?.authenticated === false;
    record(
      "GET /api/v1/auth/check",
      ok,
      `status=${r.status}, CC=${cc}, configured=${j?.password_configured}, dev=${j?.default_dev_password}`
    );
  }

  // 3. Unauthenticated & invalid Bearer 401 checks
  {
    const probes = [
      { path: "/api/v1/overview", headers: {} },
      { path: "/api/v1/system/update-check", headers: {} },
      { path: "/api/v1/auth/ro-tokens", headers: {} },
      { path: "/api/v1/overview", headers: { Authorization: "Bearer qpro_short" } },
    ];
    let all401 = true;
    const summary = [];
    for (const p of probes) {
      const r = await smokeFetch(`${cleanBase}${p.path}`, { headers: p.headers });
      await drainBody(r);
      if (r.status !== 401) all401 = false;
      summary.push(`${p.path}${p.headers.Authorization ? "[bad-bearer]" : ""}=${r.status}`);
    }
    record("Unauthenticated 401 guard", all401, summary.join(", "));
  }

  // 4. CSRF missing Origin -> 403
  {
    const r = await smokeFetch(`${cleanBase}/api/v1/auth/logout`, { method: "POST" });
    await drainBody(r);
    record("CSRF Origin guard (403)", r.status === 403, `status=${r.status}`);
  }

  // 5. HEAD /install-agent.sh + GET /theme-init.js
  {
    const rInst = await smokeFetch(`${cleanBase}/install-agent.sh`, { method: "HEAD" });
    const cc = rInst.headers.get("Cache-Control") || "";
    await drainBody(rInst);
    const rTheme = await smokeFetch(`${cleanBase}/theme-init.js`);
    await drainBody(rTheme);
    const ok = rInst.status === 200 && cc.includes("no-store") && rTheme.status === 200;
    record(
      "Installer & theme-init assets",
      ok,
      `install-agent=${rInst.status} (${cc}), theme-init=${rTheme.status}`
    );
  }

  // 6. /releases/SHA256SUMS.txt check (unless external release URL explicitly skipped)
  if (!skipReleases) {
    const r = await smokeFetch(`${cleanBase}/releases/SHA256SUMS.txt`);
    const text = r.status === 200 ? await r.text() : (await drainBody(r), "");
    const parsed = parseSha256Sums(text);
    let localExact = true;
    let localChecked = false;
    if (workerRoot) {
      const localPath = resolve(workerRoot, "public", "releases", "SHA256SUMS.txt");
      if (existsSync(localPath)) {
        localChecked = true;
        localExact = readFileSync(localPath, "utf8") === text;
      }
    }
    const ok = r.status === 200 && parsed.size >= 2 && localExact;
    record(
      "GET /releases/SHA256SUMS.txt",
      ok,
      `status=${r.status}, hashes=${parsed.size}${localChecked ? `, localExact=${localExact}` : ""}`
    );
  }

  const failed = results.filter((x) => !x.ok);
  return { ok: failed.length === 0, results, failed };
}
