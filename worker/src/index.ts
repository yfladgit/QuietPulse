import {
  handleAuthLogin,
  handleAuthLogout,
  handleBackupExport,
  handleBackupImport,
  handleBatchServers,
  handleCreateReadOnlyToken,
  handleCreateServer,
  handleDeleteReadOnlyToken,
  handleDeleteServer,
  handleEventsList,
  handleGetCfUsage,
  handleGetSettings,
  handleMuteServer,
  handleOverview,
  handlePasskeyDelete,
  handlePasskeyLoginOptions,
  handlePasskeyLoginVerify,
  handlePasskeyRegisterOptions,
  handlePasskeyRegisterVerify,
  handlePasskeysList,
  handlePutCfUsage,
  handlePutSettings,
  handleReadOnlyTokensList,
  handleReorderServers,
  handleRotateToken,
  handleSendDigestNow,
  handleServerBillingHistory,
  handleServerHistory,
  handleSystemUpdateCheck,
  handleTestNotify,
  handleUpdateServer,
} from "./api";
import {
  isAdminAuthenticated,
  isAdminPasswordConfigured,
  isSameOriginRequest,
  isUsingDefaultDevPassword,
} from "./auth";
import { runScheduledTasks } from "./cron";
import {
  handleAgentEnroll,
  handleCreateEnrollToken,
  handleListEnrollTokens,
  handleRevokeEnrollToken,
} from "./enroll";
import { handleAgentReport } from "./ingest";
import { buildAgentInstallScript } from "./installer";
import { handleReleaseAssetRequest } from "./releases";
import { verifyReadOnlyToken } from "./ro-tokens";
import type { Env } from "./types";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function withSecurityHeaders(resp: Response, isApi = false): Response {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  if (isApi && !headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method.toUpperCase();

    try {
      // 1. Public Agent Bootstrap Script (read-only systemd/OpenRC installer; supports HEAD probes)
      if (pathname === "/install-agent.sh" && (method === "GET" || method === "HEAD")) {
        const script = method === "GET" ? buildAgentInstallScript(url.origin, env) : null;
        return withSecurityHeaders(
          new Response(script, {
            status: 200,
            headers: { "Content-Type": "text/x-shellscript; charset=utf-8" },
          }),
          true
        );
      }

      // 2. Agent Telemetry Report & Single-Use Auto-Enroll Endpoints (CF Access Bypass paths)
      if (pathname === "/api/v1/report" && method === "POST") {
        return withSecurityHeaders(await handleAgentReport(req, env), true);
      }
      if (pathname === "/api/v1/enroll" && method === "POST") {
        return withSecurityHeaders(await handleAgentEnroll(req, env), true);
      }

      // 3. Auth Endpoints (Memory rate-limited; zero D1 reads on password login & auth/check)
      if (pathname === "/api/v1/auth/login" && method === "POST") {
        if (!isSameOriginRequest(req, url, false)) {
          return withSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden cross-origin request" }, { status: 403 }),
            true
          );
        }
        return withSecurityHeaders(await handleAuthLogin(req, env), true);
      }
      if (pathname === "/api/v1/auth/passkey/login-options" && method === "POST") {
        if (!isSameOriginRequest(req, url, true)) {
          return withSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden cross-origin request" }, { status: 403 }),
            true
          );
        }
        return withSecurityHeaders(await handlePasskeyLoginOptions(req, env), true);
      }
      if (pathname === "/api/v1/auth/passkey/login-verify" && method === "POST") {
        if (!isSameOriginRequest(req, url, true)) {
          return withSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden cross-origin request" }, { status: 403 }),
            true
          );
        }
        return withSecurityHeaders(await handlePasskeyLoginVerify(req, env), true);
      }
      if (pathname === "/api/v1/auth/logout" && method === "POST") {
        if (!isSameOriginRequest(req, url, true)) {
          return withSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden cross-origin request" }, { status: 403 }),
            true
          );
        }
        return withSecurityHeaders(handleAuthLogout(req), true);
      }
      if (pathname === "/api/v1/auth/check" && method === "GET") {
        const authed = await isAdminAuthenticated(req, env);
        return withSecurityHeaders(
          Response.json({
            ok: true,
            authenticated: authed,
            password_configured: isAdminPasswordConfigured(env),
            default_dev_password: isUsingDefaultDevPassword(env, req),
          }),
          true
        );
      }

      // 4. Protected Dashboard & Admin APIs — Reject BEFORE touching D1 to protect free quota!
      if (pathname.startsWith("/api/")) {
        const isAdmin = await isAdminAuthenticated(req, env);
        if (!isAdmin) {
          const roAuth = await verifyReadOnlyToken(req, env);
          if (!roAuth.ok) {
            if (roAuth.kind === "rate_limited") {
              return withSecurityHeaders(
                Response.json(
                  { ok: false, error: "Too many invalid token attempts" },
                  { status: 429, headers: { "Retry-After": String(roAuth.retryAfterSec) } }
                ),
                true
              );
            }
            if (roAuth.kind === "expired") {
              return withSecurityHeaders(
                Response.json(
                  { ok: false, code: "TOKEN_EXPIRED", error: "Read-only token has expired" },
                  { status: 401 }
                ),
                true
              );
            }
            return withSecurityHeaders(
              Response.json({ ok: false, error: "Unauthorized" }, { status: 401 }),
              true
            );
          }

          // Strict read-only whitelist for `qpro_` tokens (zero write access, PII redacted, optional server scope)
          const allowedIds = roAuth.scope.allowedServerIds;
          const isAllowedServer = (serverId: string) =>
            allowedIds.length === 0 || allowedIds.includes(serverId);

          if (pathname === "/api/v1/overview" && method === "GET") {
            return withSecurityHeaders(
              await handleOverview(env, req, {
                role: "readonly",
                includeNotes: roAuth.scope.includeNotes,
                allowedServerIds: allowedIds,
              }),
              true
            );
          }
          if (pathname === "/api/v1/events" && method === "GET") {
            return withSecurityHeaders(await handleEventsList(url, env, allowedIds), true);
          }
          const roHistMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/history$/.exec(pathname);
          if (roHistMatch && method === "GET") {
            if (!isAllowedServer(roHistMatch[1])) {
              return withSecurityHeaders(
                Response.json(
                  { ok: false, error: "Forbidden: token scope does not include this server" },
                  { status: 403 }
                ),
                true
              );
            }
            return withSecurityHeaders(await handleServerHistory(roHistMatch[1], url, env), true);
          }
          const roBillMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/billing-history$/.exec(pathname);
          if (roBillMatch && method === "GET") {
            if (!isAllowedServer(roBillMatch[1])) {
              return withSecurityHeaders(
                Response.json(
                  { ok: false, error: "Forbidden: token scope does not include this server" },
                  { status: 403 }
                ),
                true
              );
            }
            return withSecurityHeaders(
              await handleServerBillingHistory(roBillMatch[1], url, env),
              true
            );
          }

          return withSecurityHeaders(
            Response.json(
              { ok: false, error: "Forbidden: read-only token cannot access this endpoint" },
              { status: 403 }
            ),
            true
          );
        }

        // Enforce strict same-origin check on Cookie-authenticated state-changing requests
        // (defends against sibling-subdomain CSRF where SameSite=Strict still sends cookies)
        if (method !== "GET" && method !== "HEAD" && !isSameOriginRequest(req, url, true)) {
          return withSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden cross-origin request" }, { status: 403 }),
            true
          );
        }

        if (pathname === "/api/v1/overview" && method === "GET") {
          return withSecurityHeaders(await handleOverview(env, req, { role: "admin" }), true);
        }
        if (pathname === "/api/v1/events" && method === "GET") {
          return withSecurityHeaders(await handleEventsList(url, env), true);
        }
        if (pathname === "/api/v1/servers" && method === "POST") {
          return withSecurityHeaders(await handleCreateServer(req, env), true);
        }
        if (pathname === "/api/v1/servers/reorder" && method === "POST") {
          return withSecurityHeaders(await handleReorderServers(req, env), true);
        }
        if (pathname === "/api/v1/servers/batch" && method === "POST") {
          return withSecurityHeaders(await handleBatchServers(req, env), true);
        }
        if (pathname === "/api/v1/enroll-tokens" && method === "GET") {
          return withSecurityHeaders(await handleListEnrollTokens(env), true);
        }
        if (pathname === "/api/v1/enroll-tokens" && method === "POST") {
          return withSecurityHeaders(await handleCreateEnrollToken(req, env), true);
        }
        const revokeEnrollMatch = /^\/api\/v1\/enroll-tokens\/([a-f0-9]+)$/.exec(pathname);
        if (revokeEnrollMatch && method === "DELETE") {
          return withSecurityHeaders(await handleRevokeEnrollToken(revokeEnrollMatch[1], env), true);
        }
        if (pathname === "/api/v1/auth/passkeys" && method === "GET") {
          return withSecurityHeaders(await handlePasskeysList(req, env), true);
        }
        if (pathname === "/api/v1/auth/passkeys/register-options" && method === "POST") {
          return withSecurityHeaders(await handlePasskeyRegisterOptions(req, env), true);
        }
        if (pathname === "/api/v1/auth/passkeys/register-verify" && method === "POST") {
          return withSecurityHeaders(await handlePasskeyRegisterVerify(req, env), true);
        }
        const delPasskeyPostMatch = /^\/api\/v1\/auth\/passkeys\/([A-Za-z0-9_-]+)\/delete$/.exec(
          pathname
        );
        if (delPasskeyPostMatch && method === "POST") {
          return withSecurityHeaders(
            await handlePasskeyDelete(delPasskeyPostMatch[1], req, env),
            true
          );
        }
        const delPasskeyMatch = /^\/api\/v1\/auth\/passkeys\/([A-Za-z0-9_-]+)$/.exec(pathname);
        if (delPasskeyMatch && method === "DELETE") {
          return withSecurityHeaders(await handlePasskeyDelete(delPasskeyMatch[1], req, env), true);
        }
        if (pathname === "/api/v1/auth/ro-tokens" && method === "GET") {
          return withSecurityHeaders(await handleReadOnlyTokensList(env), true);
        }
        if (pathname === "/api/v1/auth/ro-tokens" && method === "POST") {
          return withSecurityHeaders(await handleCreateReadOnlyToken(req, env), true);
        }
        const delRoPostMatch = /^\/api\/v1\/auth\/ro-tokens\/([a-f0-9]+)\/delete$/.exec(pathname);
        if (delRoPostMatch && method === "POST") {
          return withSecurityHeaders(
            await handleDeleteReadOnlyToken(delRoPostMatch[1], req, env),
            true
          );
        }
        const delRoMatch = /^\/api\/v1\/auth\/ro-tokens\/([a-f0-9]+)$/.exec(pathname);
        if (delRoMatch && method === "DELETE") {
          return withSecurityHeaders(await handleDeleteReadOnlyToken(delRoMatch[1], req, env), true);
        }

        if (pathname === "/api/v1/settings" && method === "GET") {
          return withSecurityHeaders(await handleGetSettings(env, req), true);
        }
        if (pathname === "/api/v1/settings" && method === "PUT") {
          return withSecurityHeaders(await handlePutSettings(req, env), true);
        }
        if (pathname === "/api/v1/notify/test" && method === "POST") {
          return withSecurityHeaders(await handleTestNotify(env), true);
        }
        if (pathname === "/api/v1/notify/digest" && method === "POST") {
          return withSecurityHeaders(await handleSendDigestNow(env), true);
        }
        if (pathname === "/api/v1/backup/export" && method === "GET") {
          return withSecurityHeaders(await handleBackupExport(env, req), true);
        }
        if (pathname === "/api/v1/backup/import" && method === "POST") {
          return withSecurityHeaders(await handleBackupImport(req, env), true);
        }
        // Manual cron trigger endpoint for admin testing/debugging
        if (pathname === "/api/v1/cron/run" && method === "POST") {
          const res = await runScheduledTasks(env);
          return withSecurityHeaders(Response.json({ ok: true, ...res }), true);
        }
        if (pathname === "/api/v1/system/update-check" && method === "GET") {
          return withSecurityHeaders(await handleSystemUpdateCheck(url, env), true);
        }
        if (pathname === "/api/v1/system/cf-usage" && method === "GET") {
          return withSecurityHeaders(await handleGetCfUsage(url, req, env), true);
        }
        if (pathname === "/api/v1/system/cf-usage" && method === "PUT") {
          return withSecurityHeaders(await handlePutCfUsage(req, env), true);
        }

        const histMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/history$/.exec(pathname);
        if (histMatch && method === "GET") {
          return withSecurityHeaders(await handleServerHistory(histMatch[1], url, env), true);
        }
        const billHistMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/billing-history$/.exec(pathname);
        if (billHistMatch && method === "GET") {
          return withSecurityHeaders(
            await handleServerBillingHistory(billHistMatch[1], url, env),
            true
          );
        }

        const rotateMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/rotate-token$/.exec(pathname);
        if (rotateMatch && method === "POST") {
          return withSecurityHeaders(await handleRotateToken(rotateMatch[1], env), true);
        }

        const muteMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)\/mute$/.exec(pathname);
        if (muteMatch && method === "POST") {
          return withSecurityHeaders(await handleMuteServer(muteMatch[1], req, env), true);
        }

        const srvMatch = /^\/api\/v1\/servers\/([a-z0-9-]+)$/.exec(pathname);
        if (srvMatch) {
          if (method === "PUT") {
            return withSecurityHeaders(await handleUpdateServer(srvMatch[1], req, env), true);
          }
          if (method === "DELETE") {
            return withSecurityHeaders(await handleDeleteServer(srvMatch[1], env), true);
          }
        }

        return withSecurityHeaders(
          Response.json({ ok: false, error: "API route not found" }, { status: 404 }),
          true
        );
      }

      // 5. Self-hosted /releases/* (static assets first, optional version-pinned edge cache proxy)
      if (pathname.startsWith("/releases/")) {
        return withSecurityHeaders(
          await handleReleaseAssetRequest(req, pathname, method, env, ctx)
        );
      }

      // 6. Fallback to static frontend assets
      if (env.ASSETS) {
        return withSecurityHeaders(await env.ASSETS.fetch(req));
      }
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.error("[QuietPulse Worker Error]", err);
      return withSecurityHeaders(
        Response.json(
          {
            ok: false,
            error: "Internal Server Error",
          },
          { status: 500 }
        ),
        pathname.startsWith("/api/")
      );
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledTasks(env, controller.scheduledTime || Date.now()));
  },
} satisfies ExportedHandler<Env>;
