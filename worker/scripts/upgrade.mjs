#!/usr/bin/env node
/**
 * QuietPulse One-Command Version Upgrade Helper (`pnpm run upgrade`)
 * Cross-platform (Windows PowerShell / macOS / Linux), zero third-party dependencies.
 *
 * Safely performs:
 *  1. Parses `worker/wrangler.jsonc` to discover your actual D1 `database_name` & `AGENT_RELEASE_BASE_URL`
 *  2. Optionally fetches & fast-forwards/checks out the latest upstream Release tag (skip with `--skip-git`)
 *  3. Applies remote D1 SQL migrations (`wrangler d1 migrations apply <db_name> --remote`)
 *  4. Downloads & SHA-256 verifies dual-arch `qp-agent` static binaries into `worker/public/releases/`
 *     (unless `AGENT_RELEASE_BASE_URL` is configured)
 *  5. Runs `pnpm run typecheck`, `pnpm test`, and `pnpm run deploy`
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");
const repoRoot = resolve(workerRoot, "..");

const DEFAULT_REPO_SLUG = "yfladgit/QuietPulse";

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
  return { dbName, dbId, releaseBase };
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

function runCmd(cmd, args, cwd, dryRun) {
  const display = `${cmd} ${args.join(" ")}`;
  if (dryRun) {
    console.log(`[dry-run] (${cwd}) $ ${display}`);
    return;
  }
  console.log(`\n[QuietPulse Upgrade] $ ${display}`);
  const isWin = process.platform === "win32";
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: isWin,
  });
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (exit ${res.status ?? 1}): ${display}`);
  }
}

async function downloadAndVerifyBinaries(tag, dryRun) {
  const baseUrl = tag
    ? `https://github.com/${DEFAULT_REPO_SLUG}/releases/download/${tag}`
    : `https://github.com/${DEFAULT_REPO_SLUG}/releases/latest/download`;
  const relDir = resolve(workerRoot, "public", "releases");

  if (dryRun) {
    console.log(`[dry-run] Download & verify amd64/arm64 qp-agent from ${baseUrl} -> ${relDir}`);
    return;
  }

  mkdirSync(relDir, { recursive: true });
  console.log(`\n[QuietPulse Upgrade] 正在拉取并校验预编译 Agent 二进制 (${baseUrl}) ...`);

  const sumsResp = await fetch(`${baseUrl}/SHA256SUMS.txt`);
  if (!sumsResp.ok) {
    throw new Error(`拉取 SHA256SUMS.txt 失败 (HTTP ${sumsResp.status})`);
  }
  const sumsText = await sumsResp.text();
  const sumsMap = parseSha256Sums(sumsText);

  for (const binName of ["qp-agent-linux-amd64", "qp-agent-linux-arm64"]) {
    const expectedHash = sumsMap.get(binName);
    if (!expectedHash) {
      throw new Error(`SHA256SUMS.txt 中未找到 ${binName} 的有效校验值`);
    }
    const resp = await fetch(`${baseUrl}/${binName}`);
    if (!resp.ok) {
      throw new Error(`下载 ${binName} 失败 (HTTP ${resp.status})`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 4 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      throw new Error(`${binName} 不是合法的 ELF 可执行文件`);
    }
    const actualHash = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`${binName} SHA-256 校验不匹配 (expected ${expectedHash}, got ${actualHash})`);
    }
    writeFileSync(resolve(relDir, binName), buf);
    console.log(`  ✓ ${binName} 校验通过 (${actualHash.slice(0, 12)}...)`);
  }

  for (const optBin of ["qp-agent-freebsd-amd64", "qp-agent-freebsd-arm64"]) {
    const expectedHash = sumsMap.get(optBin);
    if (!expectedHash) continue;
    const resp = await fetch(`${baseUrl}/${optBin}`);
    if (!resp.ok) continue;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 4 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      throw new Error(`${optBin} 不是合法的 ELF 可执行文件`);
    }
    const actualHash = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`${optBin} SHA-256 校验不匹配`);
    }
    writeFileSync(resolve(relDir, optBin), buf);
    console.log(`  ✓ ${optBin} 校验通过 (${actualHash.slice(0, 12)}...)`);
  }

  writeFileSync(resolve(relDir, "SHA256SUMS.txt"), sumsText, "utf8");
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const skipGit = args.includes("--skip-git");
  const skipBinaries = args.includes("--skip-binaries");
  const tagIdx = args.indexOf("--tag");
  const explicitTag = tagIdx >= 0 && args[tagIdx + 1] ? args[tagIdx + 1].trim() : "";

  const wranglerPath = resolve(workerRoot, "wrangler.jsonc");
  const fallbackExamplePath = resolve(workerRoot, "wrangler.example.jsonc");
  if (!existsSync(wranglerPath) && !dryRun) {
    throw new Error(
      `未找到 worker/wrangler.jsonc，请先完成首次部署配置后再运行 pnpm run upgrade`
    );
  }

  const rawCfg = readFileSync(existsSync(wranglerPath) ? wranglerPath : fallbackExamplePath, "utf8");
  const meta = extractWranglerUpgradeMeta(rawCfg);

  if (!dryRun && isPlaceholderDatabaseId(meta.dbId)) {
    throw new Error(`worker/wrangler.jsonc 中的 database_id 尚未填写有效 UUID`);
  }

  console.log(
    `[QuietPulse Upgrade] 目标 D1 数据库: ${meta.dbName}${meta.releaseBase ? ` · 远程二进制源: ${meta.releaseBase}` : " · 同源托管二进制"}`
  );

  let targetTag = explicitTag;
  if (!skipGit && existsSync(resolve(repoRoot, ".git"))) {
    runCmd("git", ["fetch", "--tags", "--force"], repoRoot, dryRun);
    if (!targetTag && !dryRun) {
      const tagOut = spawnSync("git", ["tag", "-l", "v*", "--sort=-v:refname"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      const latest = (tagOut.stdout || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (latest) targetTag = latest;
    }
    if (targetTag) {
      runCmd("git", ["checkout", targetTag], repoRoot, dryRun);
    }
  }

  runCmd("pnpm", ["install"], workerRoot, dryRun);
  runCmd(
    "npx",
    ["wrangler", "d1", "migrations", "apply", meta.dbName, "--remote"],
    workerRoot,
    dryRun
  );

  if (!skipBinaries && !meta.releaseBase) {
    await downloadAndVerifyBinaries(targetTag, dryRun);
  }

  runCmd("pnpm", ["run", "build:web"], workerRoot, dryRun);
  runCmd("pnpm", ["run", "typecheck"], workerRoot, dryRun);
  runCmd("pnpm", ["test"], workerRoot, dryRun);
  runCmd("pnpm", ["run", "deploy"], workerRoot, dryRun);

  console.log(
    `\n✓ QuietPulse 升级完成！如需同步升级各 Linux / OpenWrt / FreeBSD 节点的只读 Agent 二进制，在面板复制通用升级命令 (--upgrade-only) 到节点执行即可。`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`\n[QuietPulse Upgrade Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
