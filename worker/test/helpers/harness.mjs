import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const root = resolve(__dirname, "..", "..");
export const repoRoot = resolve(root, "..");

const tmp = mkdtempSync(join(tmpdir(), "qp-test-"));

// Bundle Worker TS modules to temp ESM once per test process for fast native Node testing
await build({
  entryPoints: [
    resolve(root, "src/index.ts"),
    resolve(root, "src/billing.ts"),
    resolve(root, "src/governance.ts"),
    resolve(root, "src/auth.ts"),
    resolve(root, "src/passkey.ts"),
    resolve(root, "src/ro-tokens.ts"),
    resolve(root, "src/cf-usage.ts"),
    resolve(root, "src/notify.ts"),
    resolve(root, "src/smtp.ts"),
    resolve(root, "src/enroll.ts"),
    resolve(root, "src/api.ts"),
    resolve(root, "src/ingest.ts"),
    resolve(root, "src/cron.ts"),
    resolve(root, "src/installer.ts"),
    resolve(root, "src/releases.ts"),
    resolve(root, "src/updates.ts"),
    resolve(root, "web/format.ts"),
    resolve(root, "web/csv.ts"),
    resolve(root, "web/i18n.ts"),
  ],
  outdir: tmp,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  external: ["cloudflare:email", "cloudflare:sockets"],
});

export const workerEntry = (await import(pathToFileURL(join(tmp, "src/index.js")).href)).default;
export const billing = await import(pathToFileURL(join(tmp, "src/billing.js")).href);
export const governance = await import(pathToFileURL(join(tmp, "src/governance.js")).href);
export const auth = await import(pathToFileURL(join(tmp, "src/auth.js")).href);
export const passkey = await import(pathToFileURL(join(tmp, "src/passkey.js")).href);
export const roTokens = await import(pathToFileURL(join(tmp, "src/ro-tokens.js")).href);
export const cfUsage = await import(pathToFileURL(join(tmp, "src/cf-usage.js")).href);
export const notify = await import(pathToFileURL(join(tmp, "src/notify.js")).href);
export const smtp = await import(pathToFileURL(join(tmp, "src/smtp.js")).href);
export const enroll = await import(pathToFileURL(join(tmp, "src/enroll.js")).href);
export const api = await import(pathToFileURL(join(tmp, "src/api.js")).href);
export const ingest = await import(pathToFileURL(join(tmp, "src/ingest.js")).href);
export const cron = await import(pathToFileURL(join(tmp, "src/cron.js")).href);
export const installer = await import(pathToFileURL(join(tmp, "src/installer.js")).href);
export const releases = await import(pathToFileURL(join(tmp, "src/releases.js")).href);
export const updates = await import(pathToFileURL(join(tmp, "src/updates.js")).href);
export const webFormat = await import(pathToFileURL(join(tmp, "web/format.js")).href);
export const webCsv = await import(pathToFileURL(join(tmp, "web/csv.js")).href);
export const deployLib = await import(pathToFileURL(resolve(root, "scripts/deploy-lib.mjs")).href);
export const setupHelper = await import(pathToFileURL(resolve(root, "scripts/setup.mjs")).href);
export const upgradeHelper = await import(pathToFileURL(resolve(root, "scripts/upgrade.mjs")).href);
export const checkVersionHelper = await import(
  pathToFileURL(resolve(root, "scripts/check-version.mjs")).href
);
export const bumpVersionHelper = await import(
  pathToFileURL(resolve(root, "scripts/bump-version.mjs")).href
);

// Load all production D1 SQL migrations in deterministic filename order
const migrationsDir = resolve(root, "migrations");
const MIGRATIONS = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(resolve(migrationsDir, name), "utf-8"));

/**
 * Lightweight D1-compatible adapter over Node's built-in SQLite (`node:sqlite`)
 * running the exact production SQL migrations.
 */
export function createTestD1(queryLog = null) {
  const db = new DatabaseSync(":memory:");
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }

  function makeStatement(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...args) {
        if (args.length > 100) {
          throw new Error(`D1_ERROR: too many SQL variables (${args.length} > 100)`);
        }
        return makeStatement(sql, args);
      },
      async first(col) {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const row = stmt.get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const results = stmt.all(...params);
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        if (queryLog) queryLog.push(sql.trim());
        const stmt = db.prepare(sql);
        const info = stmt.run(...params);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(stmts) {
      const out = [];
      db.exec("BEGIN");
      try {
        for (const s of stmts) {
          const stripped = s._sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, "");
          if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(stripped) || /\bRETURNING\b/i.test(stripped)) {
            out.push(await s.all());
          } else {
            out.push(await s.run());
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return out;
    },
  };
}

export function runInstallerShell(t, lines) {
  const gitShell = join(process.env.ProgramFiles || "C:/Program Files", "Git", "bin", "sh.exe");
  const shell = process.platform === "win32" && existsSync(gitShell) ? gitShell : "sh";
  const result = spawnSync(shell, ["-eu"], { encoding: "utf8", input: lines.join("\n") });
  if (process.platform === "win32" && result.error?.code === "ENOENT") {
    t.skip("POSIX sh unavailable");
    return;
  }
  assert.ifError(result.error);
  return result;
}

test.after(() => {
  rmSync(tmp, { recursive: true, force: true });
});
