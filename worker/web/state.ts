import { DEFAULT_FX_RATES_TO_CNY, type CurrencyCode, type OverviewSortKey } from "./format";
import { tr } from "./i18n";
import type {
  BillingCycleHistoryItem,
  CfUsageResponse,
  ClientServer,
  CronHealthInfo,
  EnrollTokenItem,
  EventRecord,
  HistoryPoint,
  NotifyBindings,
  OverviewResponse,
  PasskeyPublicItem,
  ProjectMeta,
  ReadOnlyTokenItem,
  UpdateCheckResponse,
} from "./types";

export const PASSKEY_HINT_STORAGE_KEY = "qp-passkey-bound";
export const CPU_SCALE_STORAGE_KEY = "qp-cpu-scale";
export const FX_STORAGE_KEY = "qp-finops-fx";
export const OVERVIEW_SORT_STORAGE_KEY = "qp-overview-sort";

export interface FreshEnrollTokenState {
  id: string;
  key: string;
  hint: string;
  presetName: string;
  presetTags?: string[];
  expiresAt: number;
}

export interface DetailHistoryCache {
  points: HistoryPoint[];
  includeDate: boolean;
  unitBase: 1000 | 1024;
}

export const appState = {
  serversCache: [] as ClientServer[],
  lastOverviewData: null as OverviewResponse | null,
  passkeysCache: [] as PasskeyPublicItem[],
  roTokensCache: [] as ReadOnlyTokenItem[],
  freshRoToken: null as { token: string; label: string } | null,
  cfUsageCache: null as CfUsageResponse | null,
  serverTimeSec: Math.floor(Date.now() / 1000),
  projectMeta: {
    update_check_enabled: true,
    repo: "yfladgit/QuietPulse",
    repo_url: "https://github.com/yfladgit/QuietPulse",
    releases_url: "https://github.com/yfladgit/QuietPulse/releases",
    docs_url: "https://yfladgit.github.io/QuietPulse/",
    license: "MIT",
  } as ProjectMeta,
  lastUpdateCheck: null as UpdateCheckResponse | null,
  lastCronHealth: undefined as CronHealthInfo | undefined,
  eventsRequestSeq: 0,
  customReportOrigin: "",
  lastOverviewFetchedAtMs: 0,
  activeTab: "overview" as "overview" | "events" | "manage",
  activeManageSubtab: "nodes" as "nodes" | "notify" | "system",
  activeFilter: "all" as "all" | "overseas" | "domestic" | "attention",
  activeTag: "",
  activeBatchUpgradeTag: "",
  searchQuery: "",
  manageSearchQuery: "",
  overviewSort: "manual" as OverviewSortKey,
  overviewSortDir: "desc" as "asc" | "desc",
  selectedManageNodeIds: new Set<string>(),
  viewMode: "cards" as "cards" | "table",
  isDraggingCard: false,
  activeEventCat: "all",
  activeEventNode: "all",
  activeEventSeverity: "all" as "all" | "alerts" | "critical" | "delivery_failed",
  activeEventDays: "30" as "1" | "7" | "30" | "90" | "365",
  eventSearchQuery: "",
  eventsCache: [] as EventRecord[],
  scriptServerId: "",
  freshPlainTokens: new Map<string, string>(), // In-memory only right after create/rotate
  freshEnrollToken: null as FreshEnrollTokenState | null,
  pendingEnrollTokens: [] as EnrollTokenItem[],
  cachedBindings: null as NotifyBindings | null,
  notifyFormDirty: false,
  notifySettingsLoaded: false,
  savedTgApiBase: "",
  savedSmtpHost: "",
  savedSmtpPort: 465,
  settingsLoadPromise: null as Promise<void> | null,
  enrollLoadPromise: null as Promise<void> | null,
  cpuChartScale: "fixed" as "fixed" | "auto",
  detailHistoryCache: null as DetailHistoryCache | null,
  detailServerId: "",
  detailRange: "24h" as "24h" | "7d" | "30d" | "90d",
  detailBillingRows: [] as BillingCycleHistoryItem[],
  detailBillingLoadedFor: "",
  historyReqSeq: 0,
  historyAbortCtrl: null as AbortController | null,
  countdownSec: 30,
  autoRefreshPaused: false,
  isRefreshingOverview: false,
  currentThemeMode: "system" as "system" | "light" | "dark",
  lastAuthBannerState: "none" as "none" | "dev" | "unconfigured",
};

// Version bridge keeps `let workerVersion = "x.y.z";` anchored in app.ts for version scripts.
let versionGetter: () => string = () => "1.6.1";
let versionSetter: (next: string) => void = () => {};

export function bindWorkerVersion(getter: () => string, setter: (next: string) => void): void {
  versionGetter = getter;
  versionSetter = setter;
}

export function getWorkerVersion(): string {
  return versionGetter();
}

export function setWorkerVersion(next: string): void {
  versionSetter(next);
}

// Shell-level hooks registered once by app.ts to keep domain modules strictly acyclic.
export const shellHooks = {
  showAuthScreen: (_isDefaultDev = false, _passwordConfigured = true): void => {},
  showAppShell: (): void => {},
  refreshOverview: async (): Promise<boolean> => false,
  switchTab: (
    _tab: "overview" | "events" | "manage",
    _manageSubtab?: "nodes" | "notify" | "system"
  ): void => {},
  switchManageSubtab: (_sub: "nodes" | "notify" | "system"): void => {},
  loadAndRenderEvents: async (): Promise<void> => {},
  renderHeroKpis: (_data: OverviewResponse): void => {},
  loadNotifySettingsForm: async (_force = false): Promise<void> => {},
};

export function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

export function isDemoMode(): boolean {
  return Boolean((window as unknown as { __QP_DEMO_MODE__?: boolean }).__QP_DEMO_MODE__);
}

export function getScriptOrigin(): string {
  return (appState.customReportOrigin || window.location.origin).replace(/\/+$/, "");
}

// ---------------- Top-Layer Dialog Helpers (Modern Web Guidance) ----------------

let supportsDisplayTransition: boolean | undefined;
function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

export async function closeDialogSmooth(dlg: HTMLDialogElement): Promise<void> {
  const nativeExit = window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay();
  if (!nativeExit) {
    dlg.setAttribute("data-closing", "");
    const anims = dlg.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 260)),
      ]);
    }
    dlg.removeAttribute("data-closing");
  }
  if (dlg.open) dlg.close();
}

export function setupDialogEnhancements(dlg: HTMLDialogElement): void {
  if (!("closedBy" in HTMLDialogElement.prototype) && dlg.getAttribute("closedby") === "any") {
    const isOutside = (ev: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dlg.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        void closeDialogSmooth(dlg);
      }
      pressedOutside = false;
    });
  }
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
  });
}

export function cssEscapeAttr(val: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(val);
  }
  return val.replace(/["\\]/g, "\\$&");
}

// ---------------- Shared Domain Helpers ----------------

export function loadCustomFxRates(): Record<CurrencyCode, number> {
  const base = { ...DEFAULT_FX_RATES_TO_CNY };
  try {
    const raw = localStorage.getItem(FX_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<Record<CurrencyCode, unknown>>;
    (["USD", "EUR", "HKD", "GBP", "JPY"] as const).forEach((code) => {
      const n = Number(parsed[code]);
      if (Number.isFinite(n) && n > 0 && n <= 200) {
        base[code] = n;
      }
    });
  } catch {
    // ignore storage restrictions
  }
  return base;
}

export function collectUniqueTags(
  servers: ClientServer[]
): Array<{ tag: string; key: string; count: number }> {
  const map = new Map<string, { tag: string; key: string; count: number }>();
  for (const s of servers) {
    const seenOnNode = new Set<string>();
    for (const raw of s.tags || []) {
      const tag = String(raw || "").trim();
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seenOnNode.has(key)) continue;
      seenOnNode.add(key);
      const cur = map.get(key);
      if (cur) cur.count += 1;
      else map.set(key, { tag, key, count: 1 });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function serverHasTag(s: ClientServer, tagKey: string): boolean {
  if (!tagKey) return true;
  return (s.tags || []).some((t) => t.toLowerCase() === tagKey);
}

export function getActiveTagLabel(servers: ClientServer[]): string {
  if (!appState.activeTag) return "";
  const match = collectUniqueTags(servers).find((item) => item.key === appState.activeTag);
  return match ? match.tag : "";
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function setServerMuteMinutes(serverId: string, minutes: number): Promise<void> {
  if (!serverId) return;
  try {
    const resp = await fetch(`/api/v1/servers/${encodeURIComponent(serverId)}/mute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes }),
    });
    if (resp.status === 401) {
      shellHooks.showAuthScreen();
      return;
    }
    if (resp.ok) {
      await shellHooks.refreshOverview();
      if (appState.activeTab === "events") {
        void shellHooks.loadAndRenderEvents();
      }
    }
  } catch {
    // ignore transient network error
  }
}

export function buildUninstallCommand(origin: string): string {
  return `curl -fsSL ${origin}/install-agent.sh | sudo sh -s -- --uninstall`;
}

export function resetSecretVisibility(inputId: string): void {
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  if (input) input.type = "password";
  const btn = document.querySelector<HTMLButtonElement>(`[data-toggle-secret="${inputId}"]`);
  if (btn) {
    btn.setAttribute("aria-pressed", "false");
    btn.textContent = tr("显示", "Show");
  }
}

export function isSafeHttpsUrl(raw: string, allowedPrefix: string): boolean {
  return typeof raw === "string" && raw.startsWith(allowedPrefix) && raw.length <= 256;
}

// ---------------- WebAuthn Base64URL Helpers ----------------

export function bytesToB64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64UrlToBytes(b64u: string): Uint8Array {
  const pad = (4 - (b64u.length % 4)) % 4;
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator.credentials?.create === "function"
  );
}

export function isValidUnpaddedBase64Url(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length % 4 !== 1 &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}
