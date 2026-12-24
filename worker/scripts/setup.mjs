#!/usr/bin/env node
/**
 * QuietPulse Interactive First-Time Setup Wizard (`pnpm run setup`)
 * Cross-platform (Windows / macOS / Linux), zero third-party dependencies.
 *
 * Automates:
 *  1. Checks Cloudflare Wrangler login (runs `wrangler login` if needed)
 *  2. Prompts (or accepts CLI flags) for custom domain, D1 region, and release hosting mode
 *  3. Creates or reuses D1 database `quietpulse-db` and writes clean `worker/wrangler.jsonc`
 *     (without the Email Routing `send_email` trap)
 *  4. Pipes randomly generated 256-bit `SESSION_SECRET` to Cloudflare Secrets (never printed/stored)
 *     and prompts blind terminal entry for `ADMIN_PASSWORD`
 *  5. Applies remote & local D1 migrations (`0001`–latest)
 *  6. Prepares Agent binaries (`static` mode) or enables `AGENT_RELEASE_EDGE_PROXY=true` (`edge_proxy`)
 *  7. Runs build:web, typecheck, test, predeploy-check, deploy, and 6-point production smoke check
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_REPO_SLUG,
  downloadAndVerifyBinaries,
  extractWranglerUpgradeMeta,
  isPlaceholderDatabaseId,
  runNodeScriptSync,
  runProductionSmokeCheck,
  runWranglerSync,
} from "./deploy-lib.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");

const VALID_LOCATIONS = new Set(["apac", "wnam", "enam", "weur", "eeur"]);
const VALID_RELEASE_MODES = new Set(["static", "edge_proxy", "github"]);

export function sanitizeCustomDomain(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

export function buildWranglerJsonc({
  domain,
  dbName = "quietpulse-db",
  dbId,
  releaseMode = "static",
  repoSlug = DEFAULT_REPO_SLUG,
}) {
  const varsLines = [
    '    "ALERT_EMAIL_PROVIDER": "none",',
    '    "ALERT_EMAIL_FROM": "",',
    '    "ALERT_EMAIL_TO": "",',
    '    "ALERT_COOLDOWN_MINUTES": "30",',
    '    "SESSION_TTL_HOURS": "720"',
  ];
  if (releaseMode === "edge_proxy") {
    varsLines[varsLines.length - 1] += ",";
    varsLines.push('    "AGENT_RELEASE_EDGE_PROXY": "true"');
  } else if (releaseMode === "github") {
    varsLines[varsLines.length - 1] += ",";
    varsLines.push(
      `    "AGENT_RELEASE_BASE_URL": "https://github.com/${repoSlug}/releases/latest/download"`
    );
  }

  return `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "quietpulse",
  "main": "src/index.ts",
  "compatibility_date": "2025-02-14",
  "workers_dev": false,
  "routes": [
    {
      "pattern": "${domain}",
      "custom_domain": true
    }
  ],
  "assets": {
    "directory": "./public",
    "binding": "ASSETS"
  },
  "triggers": {
    "crons": ["* * * * *"]
  },
  "vars": {
${varsLines.join("\n")}
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "${dbName}",
      "database_id": "${dbId}",
      "migrations_dir": "migrations"
    }
  ]
}
`;
}

function getArgVal(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1].trim() : "";
}

function findOrCreateD1Database(dbName, location, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] Ensure D1 database "${dbName}" (location=${location})`);
    return "00000000-0000-4000-8000-000000000000";
  }

  try {
    const listRes = runWranglerSync(workerRoot, ["d1", "list", "--json"], { capture: true });
    const dbs = JSON.parse(listRes.stdout || "[]");
    if (Array.isArray(dbs)) {
      const hit = dbs.find((d) => d && d.name === dbName && typeof d.uuid === "string");
      if (hit) {
        console.log(`  ✓ 复用已存在的 D1 数据库 "${dbName}"`);
        return hit.uuid;
      }
    }
  } catch {
    // Fall through to create
  }

  const createRes = runWranglerSync(
    workerRoot,
    ["d1", "create", dbName, "--location", location],
    { capture: true }
  );
  const combined = `${createRes.stdout || ""}\n${createRes.stderr || ""}`;
  const uuidMatch = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(combined);
  if (!uuidMatch) {
    throw new Error("创建 D1 数据库成功但未能解析 database_id，请检查 `wrangler d1 list` 输出。");
  }
  console.log(`  ✓ 已创建 D1 数据库 "${dbName}" (${location})`);
  return uuidMatch[0];
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const skipSecrets = args.includes("--skip-secrets");
  const skipSmoke = args.includes("--skip-smoke");
  const dbName = getArgVal(args, "--db-name") || "quietpulse-db";
  let domain = sanitizeCustomDomain(getArgVal(args, "--domain"));
  let location = (getArgVal(args, "--location") || "").toLowerCase();
  let releaseMode = (getArgVal(args, "--release-mode") || "").toLowerCase();

  const wranglerPath = resolve(workerRoot, "wrangler.jsonc");
  const existingConfig = existsSync(wranglerPath);

  console.log("========================================================");
  console.log("  QuietPulse 首次部署向导 (`pnpm run setup`)");
  console.log("========================================================");

  if (existingConfig && !dryRun) {
    const meta = extractWranglerUpgradeMeta(readFileSync(wranglerPath, "utf8"));
    if (!isPlaceholderDatabaseId(meta.dbId) && meta.customDomain) {
      console.log(
        `\n[提示] 检测到已存在有效的 worker/wrangler.jsonc (D1: ${meta.dbName})。` +
          `\n若要升级现有部署，推荐运行 \`pnpm run upgrade\`；如需重新生成配置，请先备份或移走 wrangler.jsonc。`
      );
      return;
    }
  }

  const needPrompt = !domain || !VALID_LOCATIONS.has(location) || !VALID_RELEASE_MODES.has(releaseMode);
  if (needPrompt && dryRun) {
    domain = domain || "pulse.example.com";
    location = VALID_LOCATIONS.has(location) ? location : "apac";
    releaseMode = VALID_RELEASE_MODES.has(releaseMode) ? releaseMode : "static";
  } else if (needPrompt) {
    const rl = createInterface({ input, output });
    try {
      while (!domain) {
        const ans = await rl.question(
          "\n1) 请输入托管在 Cloudflare DNS 下的面板自定义域名 (如 pulse.yourdomain.com): "
        );
        domain = sanitizeCustomDomain(ans);
        if (!domain) console.log("   请输入合法域名（不含 https:// 或路径）。");
      }
      if (!VALID_LOCATIONS.has(location)) {
        const ans = (
          await rl.question("2) D1 数据库区域 [apac/wnam/enam/weur/eeur] (默认 apac): ")
        )
          .trim()
          .toLowerCase();
        location = VALID_LOCATIONS.has(ans) ? ans : "apac";
      }
      if (!VALID_RELEASE_MODES.has(releaseMode)) {
        console.log("\n3) Agent 二进制托管方式:");
        console.log("   - static     : 本地校验并打包进 Workers Static Assets（零外联，最稳，推荐）");
        console.log("   - edge_proxy : Worker 边缘按需缓存代理 GitHub Release（免 21MB 本地上传）");
        console.log("   - github     : 受控主机直接从 GitHub Releases 下载");
        const ans = (await rl.question("   请选择 [static/edge_proxy/github] (默认 static): "))
          .trim()
          .toLowerCase();
        releaseMode = VALID_RELEASE_MODES.has(ans) ? ans : "static";
      }
    } finally {
      rl.close();
    }
  }

  // 1. Check Wrangler auth
  if (!dryRun) {
    try {
      runWranglerSync(workerRoot, ["whoami"], { capture: true });
      console.log("✓ Cloudflare Wrangler 已登录");
    } catch {
      console.log("尚未登录 Cloudflare，正在打开浏览器授权 (`wrangler login`) ...");
      runWranglerSync(workerRoot, ["login"]);
    }
  } else {
    console.log("[dry-run] Check `wrangler whoami` / `wrangler login`");
  }

  // 2. Ensure D1 DB & write wrangler.jsonc
  const dbId = findOrCreateD1Database(dbName, location, dryRun);
  const jsoncContent = buildWranglerJsonc({ domain, dbName, dbId, releaseMode });
  if (dryRun) {
    console.log(`[dry-run] Write worker/wrangler.jsonc (domain=${domain}, mode=${releaseMode})`);
  } else {
    writeFileSync(wranglerPath, jsoncContent, "utf8");
    console.log("✓ 已生成 worker/wrangler.jsonc（已规避未开通 Email Routing 的默认报错）");
  }

  // 3. Apply D1 migrations (remote + local)
  runWranglerSync(workerRoot, ["d1", "migrations", "apply", dbName, "--remote"], { dryRun });
  runWranglerSync(workerRoot, ["d1", "migrations", "apply", dbName, "--local"], { dryRun });

  // 4. Prepare binaries (static mode)
  if (releaseMode === "static") {
    await downloadAndVerifyBinaries({ workerRoot, dryRun });
  }

  // 5. Build, typecheck, test, predeploy check
  runNodeScriptSync(workerRoot, "scripts/build-web.mjs", [], { dryRun });
  runNodeScriptSync(workerRoot, "node_modules/typescript/bin/tsc", ["--noEmit"], { dryRun });
  runNodeScriptSync(workerRoot, "node_modules/typescript/bin/tsc", ["-p", "web/tsconfig.json", "--noEmit"], {
    dryRun,
  });
  runNodeScriptSync(workerRoot, "test/core.test.mjs", [], { dryRun });
  if (!dryRun) {
    runNodeScriptSync(workerRoot, "scripts/predeploy-check.mjs");
  }

  // 6. Deploy Worker first so secrets can be bound cleanly (or bind secrets before/after)
  runWranglerSync(workerRoot, ["deploy"], { dryRun });

  // 7. Configure Secrets safely without ever echoing plaintext
  if (!skipSecrets) {
    const sessionSecret = randomBytes(32).toString("hex");
    if (dryRun) {
      console.log("[dry-run] Pipe random 256-bit SESSION_SECRET -> `wrangler secret put SESSION_SECRET`");
      console.log("[dry-run] Interactive blind prompt -> `wrangler secret put ADMIN_PASSWORD`");
    } else {
      runWranglerSync(workerRoot, ["secret", "put", "SESSION_SECRET"], {
        input: `${sessionSecret}\n`,
      });
      console.log("✓ 已自动生成并写入 256-bit SESSION_SECRET（未落盘、未回显）");
      console.log("\n接下来请在下方安全终端提示中输入面板管理员登录口令 (ADMIN_PASSWORD):");
      runWranglerSync(workerRoot, ["secret", "put", "ADMIN_PASSWORD"]);
    }
  }

  // 8. Post-deploy smoke verification
  if (!skipSmoke && !dryRun) {
    const smoke = await runProductionSmokeCheck({
      baseUrl: `https://${domain}`,
      workerRoot,
      skipReleases: releaseMode === "github",
    });
    if (!smoke.ok) {
      throw new Error(
        `部署完成但线上冒烟存在未通过项: ${smoke.failed.map((f) => f.name).join(", ")}`
      );
    }
  } else if (dryRun) {
    console.log(`[dry-run] Run 6-point production smoke verification against https://${domain}`);
  }

  console.log("\n========================================================");
  console.log(`✓ QuietPulse 首次部署完成！面板地址: https://${domain}`);
  console.log("  后续配置：登录面板 → 「设置 → 通知」配置 SMTP/IM/Webhook，");
  console.log("  「设置 → 系统」绑定 Passkey，点击「+ 添加节点」接入服务器。");
  console.log("========================================================");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`\n[QuietPulse Setup Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
