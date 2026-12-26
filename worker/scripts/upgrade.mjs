#!/usr/bin/env node
/**
 * QuietPulse One-Command Version Upgrade Helper (`pnpm run upgrade`)
 * Cross-platform (Windows PowerShell / macOS / Linux), zero third-party dependencies.
 *
 * Safely performs:
 *  1. Parses `worker/wrangler.jsonc` to discover D1 `database_name`, `AGENT_RELEASE_BASE_URL`,
 *     `AGENT_RELEASE_EDGE_PROXY`, and custom domain
 *  2. Optionally fetches & checks out the latest upstream Release tag (skip with `--skip-git`;
 *     guards against dirty working trees)
 *  3. Applies remote D1 SQL migrations (`wrangler d1 migrations apply <db_name> --remote`)
 *  4. Downloads & ELF64/SHA-256 verifies Linux/FreeBSD `qp-agent` static binaries atomically
 *     into `worker/public/releases/` (skipped when `AGENT_RELEASE_BASE_URL` or `AGENT_RELEASE_EDGE_PROXY=true`)
 *  5. Runs single-pass build:web, typecheck, test, predeploy-check, wrangler deploy, and smoke verification
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  downloadAndVerifyBinaries,
  extractWranglerUpgradeMeta,
  isPlaceholderDatabaseId,
  parseJsoncText,
  parseSha256Sums,
  runNodeScriptSync,
  runProductionSmokeCheck,
  runWorkerTestsSync,
  runWranglerSync,
} from "./deploy-lib.mjs";

export {
  extractWranglerUpgradeMeta,
  isPlaceholderDatabaseId,
  parseJsoncText,
  parseSha256Sums,
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");
const repoRoot = resolve(workerRoot, "..");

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

function assertCleanGitTree(cwd) {
  const res = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  if (res.status === 0 && (res.stdout || "").trim().length > 0) {
    throw new Error(
      "检测到 Git 工作区存在未提交改动，已中止 `git checkout` 以防覆盖本地修改。请先提交/暂存，或加 `--skip-git` 跳过拉取标签。"
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const skipGit = args.includes("--skip-git");
  const skipBinaries = args.includes("--skip-binaries");
  const skipSmoke = args.includes("--skip-smoke");
  const tagIdx = args.indexOf("--tag");
  const explicitTag = tagIdx >= 0 && args[tagIdx + 1] ? args[tagIdx + 1].trim() : "";

  const wranglerPath = resolve(workerRoot, "wrangler.jsonc");
  const fallbackExamplePath = resolve(workerRoot, "wrangler.example.jsonc");
  if (!existsSync(wranglerPath) && !dryRun) {
    throw new Error(
      "未找到 worker/wrangler.jsonc，请先运行 `pnpm run setup` 完成首次部署配置后再运行 `pnpm run upgrade`"
    );
  }

  const rawCfg = readFileSync(existsSync(wranglerPath) ? wranglerPath : fallbackExamplePath, "utf8");
  const meta = extractWranglerUpgradeMeta(rawCfg);

  if (!dryRun && isPlaceholderDatabaseId(meta.dbId)) {
    throw new Error("worker/wrangler.jsonc 中的 database_id 尚未填写有效 UUID");
  }

  const modeLabel = meta.releaseBase
    ? `远程二进制源: ${meta.releaseBase}`
    : meta.edgeProxy
      ? "边缘按需缓存代理 (AGENT_RELEASE_EDGE_PROXY=true)"
      : "静态同源托管 (worker/public/releases/)";

  console.log(`[QuietPulse Upgrade] 目标 D1 数据库: ${meta.dbName} · ${modeLabel}`);

  let targetTag = explicitTag;
  if (!skipGit && existsSync(resolve(repoRoot, ".git"))) {
    if (!dryRun) assertCleanGitTree(repoRoot);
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
  runWranglerSync(workerRoot, ["d1", "migrations", "apply", meta.dbName, "--remote"], { dryRun });

  if (!skipBinaries && !meta.releaseBase && !meta.edgeProxy) {
    let downloadTag = targetTag;
    let inferredFromPkg = false;
    if (!downloadTag && !explicitTag) {
      try {
        const pkg = JSON.parse(readFileSync(resolve(workerRoot, "package.json"), "utf8"));
        if (typeof pkg?.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version.trim())) {
          downloadTag = `v${pkg.version.trim()}`;
          inferredFromPkg = true;
        }
      } catch {
        // Fall back to latest release
      }
    }
    try {
      await downloadAndVerifyBinaries({
        workerRoot,
        tag: downloadTag,
        repoSlug: meta.repoSlug,
        dryRun,
      });
    } catch (err) {
      if (inferredFromPkg && /HTTP 404\b/.test(String(err))) {
        console.warn(
          `[QuietPulse Upgrade] 标签 ${downloadTag} 尚未在 GitHub Releases 发布，回退至 latest Release...`
        );
        await downloadAndVerifyBinaries({
          workerRoot,
          tag: "",
          repoSlug: meta.repoSlug,
          dryRun,
        });
      } else {
        throw err;
      }
    }
  } else if (meta.edgeProxy) {
    console.log("[QuietPulse Upgrade] 已启用边缘按需缓存代理，跳过本地 21MB 二进制下载。");
  }

  // Single-pass build, typecheck, tests, predeploy check, then wrangler deploy (no duplicate build:web)
  runNodeScriptSync(workerRoot, "scripts/build-web.mjs", [], { dryRun });
  runNodeScriptSync(workerRoot, "node_modules/typescript/bin/tsc", ["--noEmit"], { dryRun });
  runNodeScriptSync(workerRoot, "node_modules/typescript/bin/tsc", ["-p", "web/tsconfig.json", "--noEmit"], {
    dryRun,
  });
  runWorkerTestsSync(workerRoot, { dryRun });
  if (!dryRun) {
    runNodeScriptSync(workerRoot, "scripts/predeploy-check.mjs");
  }
  runWranglerSync(workerRoot, ["deploy"], { dryRun });

  if (!skipSmoke && meta.customDomain) {
    if (dryRun) {
      console.log(`[dry-run] Run post-deploy smoke verification against https://${meta.customDomain}`);
    } else {
      const smoke = await runProductionSmokeCheck({
        baseUrl: `https://${meta.customDomain}`,
        workerRoot,
        skipReleases: Boolean(meta.releaseBase),
      });
      if (!smoke.ok) {
        throw new Error(
          `部署已执行但线上冒烟未通过: ${smoke.failed.map((f) => f.name).join(", ")}`
        );
      }
    }
  }

  console.log(
    "\n✓ QuietPulse 升级与线上冒烟全部完成！如需同步升级各 Linux / OpenWrt / FreeBSD 节点的只读 Agent 二进制，在面板「设置 → 系统」复制单机或批量 SSH 升级命令执行即可。"
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`\n[QuietPulse Upgrade Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
