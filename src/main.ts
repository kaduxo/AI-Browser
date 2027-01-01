/**
 * Main Process - Electron Entry Point
 * Handles window creation, WebContentsView tab management, and IPC communication
 */

import {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  dialog,
  shell,
  session,
  safeStorage,
} from "electron";
import * as path from "path";
import * as fs from "fs";
import { spawn } from "child_process";
import { pathToFileURL } from "url";
import * as http from "http";
import * as crypto from "crypto";
import type { DownloadItem } from "electron";

// Ad blocker - common ad domains
const adDomains = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "facebook.com/tr",
  "facebook.net",
  "scorecardresearch.com",
  "outbrain.com",
  "taboola.com",
  "advertising.com",
  "adnxs.com",
  "adsystem.com",
  "amazon-adsystem.com",
  "criteo.com",
  "serving-sys.com",
];

let adBlockerEnabled = true;

let mainWindow: BrowserWindow | null = null;

// Security: Keep track of allowed operations
const pendingOperations = new Map<string, { approved: boolean; data: any }>();

/**
 * Setup ad blocker
 */
function setupAdBlocker() {
  // Electron allows ONE onBeforeRequest listener per session, so the network
  // ring buffer (slice 5) is fed from this callback instead of a second
  // registration; onCompleted is registered in setupNetworkRecorder().
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    recordPendingRequest(details);
    if (!adBlockerEnabled) {
      callback({});
      return;
    }

    const url = details.url.toLowerCase();
    const shouldBlock = adDomains.some((domain) => url.includes(domain));

    if (shouldBlock) {
      console.log("[Ad Blocker] Blocked:", details.url);
      callback({ cancel: true });
    } else {
      callback({});
    }
  });
}

const UI_INDEX_FILE = path.join(__dirname, "../src/index.html");

/**
 * Hardening (slice 2): URL gates for navigation and external opens.
 */
function isAllowedPageUrl(rawUrl: string): boolean {
  const url = String(rawUrl || "").trim();
  if (url === "about:blank") return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The ONLY caller of shell.openExternal; safe by construction (http/https only).
 */
function openExternalIfSafe(rawUrl: string): boolean {
  const url = String(rawUrl || "").trim();
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  } catch {
    return false;
  }
  shell.openExternal(url).catch((error: any) => {
    console.error("[Security] openExternal failed:", error?.message || error);
  });
  return true;
}

/**
 * Create the main application window with integrated browser view
 */
function createWindow() {
  const iconPath = path.join(app.getAppPath(), "assets", "icon.png");
  const windowOptions: NonNullable<
    ConstructorParameters<typeof BrowserWindow>[0]
  > = {
    width: 1600,
    height: 1000,
    minWidth: 1200,
    minHeight: 700,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    show: false,
  };
  // Slice 7: window icon only when the asset actually exists.
  try {
    if (fs.existsSync(iconPath)) {
      windowOptions.icon = iconPath;
    }
  } catch {
    /* icon is cosmetic */
  }
  mainWindow = new BrowserWindow(windowOptions);

  // Slice 3: page content lives in WebContentsView tabs owned by the tab
  // manager below — never the deprecated BrowserView. The first tab is created
  // at the end of this function.

  // Hardening: the UI window never opens child windows and never navigates away
  // from the bundled index.html.
  const uiIndexUrl = pathToFileURL(UI_INDEX_FILE).href;
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const target = String(url || "").split("#")[0].split("?")[0];
    if (target !== uiIndexUrl) {
      event.preventDefault();
      console.warn("[Security] Blocked main-window navigation:", url);
    }
  });

  // Hardening: deny every permission request from web content (camera, mic,
  // geolocation, notifications, clipboard-read, ...). The default session is
  // shared by the main window and the BrowserView.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });

  // Load the main UI
  mainWindow.loadFile(UI_INDEX_FILE);

  // Once the UI is up, push the tab strip and active page info so the renderer
  // never starts on a stale strip.
  mainWindow.webContents.on("did-finish-load", () => {
    updateBrowserViewBounds();
    emitTabsUpdated();
    void sendPageInfo();
  });

  // Show window when ready
  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    updateBrowserViewBounds();
  });

  // Handle window resize
  mainWindow.on("resize", updateBrowserViewBounds);

  // Slice 6: keyboard shortcuts in the UI window (Ctrl/Cmd+T, W, Shift+T, L, R, F5)
  mainWindow.webContents.on("before-input-event", (event, input) => {
    handleShortcutInput(event, input);
  });

  // Close every tab's webContents when the window goes away.
  mainWindow.on("closed", () => {
    // Slice 6: flush the session snapshot while the tabs still exist, then drop
    // the pending debounce so it can never overwrite the file with an empty one.
    cancelPendingSessionSave();
    saveSessionNow();
    for (const tab of tabs) {
      try {
        tab.view.webContents.close();
      } catch {
        /* already destroyed */
      }
    }
    tabs = [];
    activeTabId = null;
    mainWindow = null;
  });

  // Startup: restore the saved session (slice 6) or one blank tab.
  restoreSessionOrCreateTab();
}

/**
 * Tab manager (slice 3): one WebContentsView per tab; only the active view is
 * attached to mainWindow.contentView.
 */

/**
 * Slice 6: runtime layout state. The renderer drives these through the
 * `layout-set` IPC (sidebar resize / collapse, toolbar and tab-strip height);
 * main clamps them and recomputes the active view bounds.
 */
type LayoutState = {
  toolbarHeight: number;
  sidebarWidth: number;
  tabBarHeight: number;
  sidebarCollapsed: boolean;
};

const LAYOUT_LIMITS = {
  toolbarHeight: { min: 48, max: 96 },
  sidebarWidth: { min: 300, max: 640 },
  tabBarHeight: { min: 28, max: 56 },
};

const layout: LayoutState = {
  toolbarHeight: 60, // Navigation toolbar height
  sidebarWidth: 450, // AI sidebar width
  tabBarHeight: 36, // Tab strip under the toolbar
  sidebarCollapsed: false,
};

function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(value);
  if (!Number.isFinite(rounded)) return min;
  return Math.min(Math.max(rounded, min), max);
}

/**
 * Apply a partial layout patch from the renderer (clamped) and recompute the
 * active tab's view bounds. Unknown / malformed fields are ignored.
 */
function applyLayoutPatch(partial: unknown): { ok: true } {
  const patch =
    partial && typeof partial === "object"
      ? (partial as Record<string, unknown>)
      : {};

  if (typeof patch.sidebarWidth === "number" && Number.isFinite(patch.sidebarWidth)) {
    layout.sidebarWidth = clampInt(
      patch.sidebarWidth,
      LAYOUT_LIMITS.sidebarWidth.min,
      LAYOUT_LIMITS.sidebarWidth.max
    );
  }
  if (typeof patch.sidebarCollapsed === "boolean") {
    layout.sidebarCollapsed = patch.sidebarCollapsed;
  }
  if (typeof patch.toolbarHeight === "number" && Number.isFinite(patch.toolbarHeight)) {
    layout.toolbarHeight = clampInt(
      patch.toolbarHeight,
      LAYOUT_LIMITS.toolbarHeight.min,
      LAYOUT_LIMITS.toolbarHeight.max
    );
  }
  if (typeof patch.tabBarHeight === "number" && Number.isFinite(patch.tabBarHeight)) {
    layout.tabBarHeight = clampInt(
      patch.tabBarHeight,
      LAYOUT_LIMITS.tabBarHeight.min,
      LAYOUT_LIMITS.tabBarHeight.max
    );
  }

  updateBrowserViewBounds();
  return { ok: true };
}

interface TabState {
  id: string; // "t1", "t2", ...
  view: WebContentsView;
  snapshotId: string | null;
  snapshotRefs: Set<string>;
  // Slice 5: per-tab observation buffers + pending page dialogs.
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntry[];
  dialogs: PageDialog[];
  // Slice 6: last favicon reported by the page (http/https/data only).
  favicon: string | null;
  // Slice 6: initial URL handed to createTab; fallback for session/close-reopen
  // bookkeeping while the view has not committed a URL yet.
  pendingUrl: string;
  // Slice 7: memory saver — frozen via debugger Page.setWebLifecycleState.
  sleeping: boolean;
  // Slice 7: last time this tab was active or loading (ms epoch).
  lastActiveAt: number;
}

type TabSummary = {
  id: string;
  title: string;
  url: string;
  active: boolean;
  favicon: string | null;
  sleeping: boolean;
};
type TabsPayload = { tabs: TabSummary[]; activeTabId: string | null };

let tabs: TabState[] = [];
let activeTabId: string | null = null;
let tabSeq = 0;

/**
 * Page observation buffers (slice 5)
 * Per-tab console ring buffer (last 200), network ring buffer (last 100) and
 * pending JS dialogs. All of it is fed from main-process events, so nothing
 * here depends on the page cooperating.
 */

type ConsoleEntry = { level: string; text: string; ts: number };
type NetworkEntry = {
  method: string;
  url: string;
  status: number;
  resourceType: string;
  ts: number;
};
type PageDialog = { type: string; message: string; ts: number };

const CONSOLE_BUFFER_LIMIT = 200;
const NETWORK_BUFFER_LIMIT = 100;
const CONSOLE_TEXT_MAX = 2000;
const PENDING_REQUEST_LIMIT = 400;
const PENDING_DIALOG_LIMIT = 50;

function findTabByWebContentsId(wcId: number): TabState | null {
  for (const tab of tabs) {
    try {
      if (
        tab.view.webContents.id === wcId &&
        !tab.view.webContents.isDestroyed()
      ) {
        return tab;
      }
    } catch {
      /* tab already destroyed */
    }
  }
  return null;
}

function pushConsoleEntry(
  tab: TabState,
  level: string,
  text: string
): ConsoleEntry {
  const entry: ConsoleEntry = {
    level,
    text: String(text == null ? "" : text).slice(0, CONSOLE_TEXT_MAX),
    ts: Date.now(),
  };
  tab.consoleEntries.push(entry);
  if (tab.consoleEntries.length > CONSOLE_BUFFER_LIMIT) {
    tab.consoleEntries.splice(
      0,
      tab.consoleEntries.length - CONSOLE_BUFFER_LIMIT
    );
  }
  return entry;
}

/**
 * Normalize a console-message level: Electron 38 reports a name
 * (info/warning/error/debug) in `event.details`, the legacy positional form
 * reports 0..3 (0 verbose, 1 info, 2 warning, 3 error).
 */
function consoleLevelName(raw: unknown, legacy?: number): string {
  if (typeof raw === "number" && Number.isFinite(raw)) legacy = raw;
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (name === "dialog") return "dialog";
  if (name === "warning" || name === "warn") return "warning";
  if (name === "error") return "error";
  if (name === "debug" || name === "verbose") return "debug";
  if (name === "info" || name === "log") return "info";
  if (typeof legacy === "number" && Number.isFinite(legacy)) {
    if (legacy >= 3) return "error";
    if (legacy === 2) return "warning";
    if (legacy === 0) return "debug";
    return "info";
  }
  return "info";
}

type WebRequestInfo = {
  id?: string | number;
  url?: string;
  method?: string;
  resourceType?: string;
  webContentsId?: number;
  statusCode?: number;
};

type PendingRequest = {
  method: string;
  url: string;
  resourceType: string;
  wcId: number;
  ts: number;
};

const pendingRequests = new Map<string, PendingRequest>();

function recordPendingRequest(details: WebRequestInfo): void {
  try {
    if (!details) return;
    const wcId =
      typeof details.webContentsId === "number" ? details.webContentsId : -1;
    if (wcId < 0) return;
    if (!findTabByWebContentsId(wcId)) return;
    const requestId = String(details.id == null ? "" : details.id);
    if (!requestId) return;
    pendingRequests.set(requestId, {
      method: String(details.method || "GET"),
      url: String(details.url || ""),
      resourceType: String(details.resourceType || ""),
      wcId,
      ts: Date.now(),
    });
    if (pendingRequests.size > PENDING_REQUEST_LIMIT) {
      const oldest = pendingRequests.keys().next().value;
      if (oldest !== undefined) pendingRequests.delete(oldest);
    }
  } catch {
    /* best effort: never break the ad blocker */
  }
}

function recordCompletedRequest(details: WebRequestInfo): void {
  try {
    if (!details) return;
    const requestId = String(details.id == null ? "" : details.id);
    const pending = requestId ? pendingRequests.get(requestId) : undefined;
    if (!pending) return;
    if (requestId) pendingRequests.delete(requestId);
    const tab = findTabByWebContentsId(pending.wcId);
    if (!tab) return;
    const entry: NetworkEntry = {
      method: pending.method,
      url: pending.url,
      status: typeof details.statusCode === "number" ? details.statusCode : 0,
      resourceType: pending.resourceType,
      ts: pending.ts,
    };
    tab.networkEntries.push(entry);
    if (tab.networkEntries.length > NETWORK_BUFFER_LIMIT) {
      tab.networkEntries.splice(
        0,
        tab.networkEntries.length - NETWORK_BUFFER_LIMIT
      );
    }
  } catch {
    /* best effort */
  }
}

/**
 * Register the webRequest.onCompleted half of the network ring buffer. The
 * onBeforeRequest half lives in setupAdBlocker (Electron allows one listener
 * per event per session).
 */
function setupNetworkRecorder(): void {
  session.defaultSession.webRequest.onCompleted((details) => {
    recordCompletedRequest(details);
  });
}

/**
 * Page dialog neutralizer (slice 5): alert auto-dismisses, confirm accepts
 * (true) and prompt accepts with "". Each call is recorded on the page and
 * pulled back into the tab's console buffer + pending dialog list.
 */
const PAGE_DIALOG_GUARD_JS = String.raw`(function(){
  if (window.__hermesDialogGuard) return false;
  window.__hermesDialogGuard = true;
  var push = function (type, message) {
    try {
      if (!Array.isArray(window.__hermesDialogs)) window.__hermesDialogs = [];
      window.__hermesDialogs.push({ type: type, message: String(message == null ? '' : message) });
    } catch (err) {}
  };
  try { window.alert = function (message) { push('alert', message); return undefined; }; } catch (err) {}
  try { window.confirm = function (message) { push('confirm', message); return true; }; } catch (err) {}
  try { window.prompt = function (message) { push('prompt', message); return ''; }; } catch (err) {}
  return true;
})()`;

const PAGE_DIALOG_DRAIN_JS = String.raw`(function(){
  var out = [];
  try {
    if (Array.isArray(window.__hermesDialogs)) out = window.__hermesDialogs;
    window.__hermesDialogs = [];
  } catch (err) {}
  return out;
})()`;

function injectDialogHandler(tab: TabState): void {
  try {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    void wc.executeJavaScript(PAGE_DIALOG_GUARD_JS).catch(() => {});
  } catch {
    /* page not ready yet */
  }
}

/** Pull dialogs the page recorded into the console buffer + pending list. */
async function drainPageDialogs(tab: TabState): Promise<void> {
  const url = currentPageUrl(tab);
  if (!url || url === "about:blank") return;
  let raw: unknown = null;
  try {
    raw = await execInPage(PAGE_DIALOG_DRAIN_JS, 3000, tab);
  } catch {
    raw = null;
  }
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as { type?: unknown; message?: unknown };
    const type = typeof record.type === "string" ? record.type : "dialog";
    const message =
      typeof record.message === "string"
        ? record.message.slice(0, 500)
        : String(record.message == null ? "" : record.message).slice(0, 500);
    tab.dialogs.push({ type, message, ts: Date.now() });
    pushConsoleEntry(tab, "dialog", "[" + type + "] " + message);
  }
  if (tab.dialogs.length > PENDING_DIALOG_LIMIT) {
    tab.dialogs.splice(0, tab.dialogs.length - PENDING_DIALOG_LIMIT);
  }
}

function takePendingDialogs(tab: TabState): PageDialog[] {
  const pending = tab.dialogs.slice();
  tab.dialogs.length = 0;
  return pending;
}

function getTab(id: string | null | undefined): TabState | null {
  const wanted = typeof id === "string" ? id.trim() : "";
  if (!wanted) return null;
  for (const tab of tabs) {
    if (tab.id === wanted) return tab;
  }
  return null;
}

function getActiveTab(): TabState | null {
  const active = getTab(activeTabId);
  return active || (tabs.length > 0 ? tabs[0] : null);
}

function activeWebContents(): BrowserWebContents | null {
  const tab = getActiveTab();
  if (!tab) return null;
  try {
    if (tab.view.webContents.isDestroyed()) return null;
    return tab.view.webContents;
  } catch {
    return null;
  }
}

function tabSummary(tab: TabState): TabSummary {
  let url = "";
  let title = "";
  try {
    url = tab.view.webContents.getURL() || "";
    title = tab.view.webContents.getTitle() || "";
  } catch {
    url = "";
    title = "";
  }
  return {
    id: tab.id,
    title,
    url,
    active: tab.id === activeTabId,
    favicon: tab.favicon || null,
    sleeping: tab.sleeping === true,
  };
}

function tabsPayload(): TabsPayload {
  return {
    tabs: tabs.map((tab) => tabSummary(tab)),
    activeTabId,
  };
}

function emitTabsUpdated(): void {
  // Slice 6: every tab lifecycle change funnels through here, so the debounced
  // session snapshot is scheduled from this one place.
  scheduleSessionSave();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("browser-tabs-updated", tabsPayload());
  } catch (error: any) {
    console.error("[Tabs] emit failed:", error?.message || error);
  }
}

function isActiveTab(tab: TabState): boolean {
  return tab.id === activeTabId;
}

function detachTabView(tab: TabState): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.contentView.removeChildView(tab.view);
  } catch {
    /* not attached */
  }
}

function attachTabView(tab: TabState): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.contentView.addChildView(tab.view);
  } catch (error: any) {
    console.error("[Tabs] attach failed:", error?.message || error);
  }
}

/**
 * Update the active tab's view bounds: below the toolbar plus the tab strip
 * (slice 6: runtime layout state), left of the sidebar (0 px when collapsed).
 */
function updateBrowserViewBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const tab = getActiveTab();
  if (!tab) return;

  const bounds = mainWindow.getBounds();
  const top = layout.toolbarHeight + layout.tabBarHeight;
  const sidebarWidth = layout.sidebarCollapsed ? 0 : layout.sidebarWidth;

  tab.view.setBounds({
    x: 0,
    y: top,
    width: Math.max(0, bounds.width - sidebarWidth),
    height: Math.max(0, bounds.height - top),
  });
}

/**
 * Per-tab hardening + navigation handlers (replaces setupBrowserViewHandlers).
 * Renderer-facing events forward only for the active tab; browser-tabs-updated
 * always fires after a title/url change.
 */
function setupTabHandlers(tab: TabState): void {
  const webContents = tab.view.webContents;

  // Navigation events
  webContents.on("did-start-loading", () => {
    // Slice 7: loading counts as activity so a loading tab is not slept.
    tab.lastActiveAt = Date.now();
    if (!isActiveTab(tab)) return;
    mainWindow?.webContents.send("browser-loading", true);
  });

  webContents.on("did-stop-loading", () => {
    emitTabsUpdated();
    if (!isActiveTab(tab)) return;
    mainWindow?.webContents.send("browser-loading", false);
    void sendPageInfo();
  });

  webContents.on("did-navigate", (event, url) => {
    emitTabsUpdated();
    if (!isActiveTab(tab)) return;
    mainWindow?.webContents.send("browser-navigated", {
      url,
      canGoBack: webContents.canGoBack(),
      canGoForward: webContents.canGoForward(),
    });
  });

  webContents.on("did-navigate-in-page", (event, url) => {
    emitTabsUpdated();
    injectDialogHandler(tab);
    if (!isActiveTab(tab)) return;
    mainWindow?.webContents.send("browser-navigated", {
      url,
      canGoBack: webContents.canGoBack(),
      canGoForward: webContents.canGoForward(),
    });
  });

  webContents.on("page-title-updated", (event, title) => {
    emitTabsUpdated();
    if (!isActiveTab(tab)) return;
    mainWindow?.webContents.send("browser-title-updated", title);
  });

  // Slice 6: favicon capture (http/https/data only, first acceptable entry).
  webContents.on("page-favicon-updated", (event, favicons) => {
    const next = pickFaviconUrl(favicons);
    if (!next || next === tab.favicon) return;
    tab.favicon = next;
    emitTabsUpdated();
  });

  // Slice 6: keyboard shortcuts work while focus is inside the page too.
  webContents.on("before-input-event", (event, input) => {
    handleShortcutInput(event, input);
  });

  // Security: page-initiated navigations stay on http(s) / about:blank.
  webContents.on("will-navigate", (event, url) => {
    if (!isAllowedPageUrl(url)) {
      event.preventDefault();
      console.warn("[Security] Blocked page navigation:", url);
    }
  });

  // Security: window.open / target=_blank only for http(s) URLs, opened in the
  // system browser; everything else (file:, javascript:, custom schemes) denied.
  webContents.setWindowOpenHandler(({ url }) => {
    if (!openExternalIfSafe(url)) {
      console.warn("[Security] Blocked window.open:", url);
    }
    return { action: "deny" };
  });

  // Slice 5: console ring buffer. Electron 38 reports `event.details`; the
  // older positional args (level, message, line, sourceId) stay as fallback.
  webContents.on("console-message", (...args: any[]) => {
    try {
      const event = args[0];
      const level = args[1];
      const message = args[2];
      const details = event && event.details ? event.details : null;
      if (details) {
        pushConsoleEntry(
          tab,
          consoleLevelName(details.level),
          String(details.message == null ? "" : details.message)
        );
      } else {
        pushConsoleEntry(
          tab,
          consoleLevelName(
            undefined,
            typeof level === "number" ? level : undefined
          ),
          String(message == null ? "" : message)
        );
      }
    } catch {
      /* a log line must never break page loading */
    }
  });

  // Slice 5: beforeunload prompts are suppressed (the unload is allowed).
  webContents.on("will-prevent-unload", (event) => {
    event.preventDefault();
  });

  // Slice 5: neutralize alert/confirm/prompt as soon as the DOM exists.
  webContents.on("dom-ready", () => {
    injectDialogHandler(tab);
  });
}

/**
 * Create a tab, attach its view and make it active. When `url` is given it is
 * loaded through the awaited navigate path (navigation runs in the background
 * so the tab can be selected immediately).
 */
function createTab(url?: string): TabState {
  tabSeq += 1;
  const id = `t${tabSeq}`;
  const view = new WebContentsView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: true,
    },
  });
  const wantedUrl = typeof url === "string" ? url.trim() : "";
  const tab: TabState = {
    id,
    view,
    snapshotId: null,
    snapshotRefs: new Set<string>(),
    consoleEntries: [],
    networkEntries: [],
    dialogs: [],
    favicon: null,
    pendingUrl: wantedUrl,
    sleeping: false,
    lastActiveAt: Date.now(),
  };

  const previous = getActiveTab();
  tabs.push(tab);
  setupTabHandlers(tab);

  if (previous && previous.id !== tab.id) detachTabView(previous);
  activeTabId = tab.id;
  attachTabView(tab);
  updateBrowserViewBounds();
  emitTabsUpdated();

  if (wantedUrl) {
    void navigateInternal(wantedUrl, tab).catch((error: any) => {
      console.error("[Tabs] initial navigation failed:", error?.message || error);
    });
  }

  return tab;
}

function selectTab(id: string): TabState | null {
  const target = getTab(id);
  if (!target) return null;

  // Slice 7: selecting a sleeping tab wakes it (lifecycle back to active).
  void wakeTab(target);

  const previous = getTab(activeTabId);
  const changed = !previous || previous.id !== target.id;
  if (changed) {
    if (previous) detachTabView(previous);
    activeTabId = target.id;
    attachTabView(target);
  }
  updateBrowserViewBounds();
  emitTabsUpdated();

  if (changed) {
    void sendPageInfo();
    try {
      const wc = target.view.webContents;
      mainWindow?.webContents.send("browser-navigated", {
        url: wc.getURL() || "",
        canGoBack: wc.canGoBack(),
        canGoForward: wc.canGoForward(),
      });
      mainWindow?.webContents.send("browser-loading", wc.isLoading());
    } catch {
      /* tab may already be destroyed */
    }
  }

  return target;
}

function closeTab(id: string): boolean {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return false;

  const closed = tabs[index];
  // Slice 6: remember the last closed http(s) URL for Ctrl/Cmd+Shift+T.
  rememberClosedTab(closed);
  tabs.splice(index, 1);
  detachTabView(closed);
  // Slice 7: release the sleep debugger before the webContents goes away.
  try {
    if (closed.view.webContents.debugger.isAttached()) {
      closed.view.webContents.debugger.detach();
    }
  } catch {
    /* best effort */
  }
  try {
    closed.view.webContents.close();
  } catch {
    /* already destroyed */
  }

  const wasActive = activeTabId === closed.id;
  if (wasActive) {
    const next = tabs[index] || tabs[index - 1] || null;
    activeTabId = next ? next.id : null;
    if (next) {
      attachTabView(next);
      updateBrowserViewBounds();
    }
  }

  if (tabs.length === 0) {
    // Keep one tab open: a fresh blank tab (createTab emits the update).
    createTab();
    return true;
  }

  emitTabsUpdated();
  if (wasActive) {
    void sendPageInfo();
  }
  return true;
}

/**
 * Slice 6: tab move, favicons, closed-tab stack, session restore and
 * keyboard shortcuts.
 */

/** Reorder the `tabs` array to the clamped `index` and emit the new order. */
function moveTab(id: string, index: number): boolean {
  const from = tabs.findIndex((tab) => tab.id === id);
  if (from === -1) return false;
  if (typeof index !== "number" || !Number.isFinite(index)) return false;

  const to = clampInt(index, 0, Math.max(0, tabs.length - 1));
  if (to === from) return true;

  const [moved] = tabs.splice(from, 1);
  tabs.splice(to, 0, moved);
  emitTabsUpdated();
  return true;
}

/** Current URL of a tab (falls back to the URL it was created with). */
function tabUrl(tab: TabState): string {
  try {
    const current = String(tab.view.webContents.getURL() || "").trim();
    if (current) return current;
  } catch {
    /* view already destroyed */
  }
  return tab.pendingUrl || "";
}

/** First http/https/data favicon URL, or null when none qualifies. */
function pickFaviconUrl(favicons: unknown): string | null {
  if (!Array.isArray(favicons)) return null;
  for (const candidate of favicons) {
    if (typeof candidate !== "string") continue;
    const value = candidate.trim();
    if (!value) continue;
    let protocol = "";
    if (value.slice(0, 5).toLowerCase() === "data:") {
      protocol = "data:";
    } else {
      try {
        protocol = new URL(value).protocol;
      } catch {
        continue;
      }
    }
    if (protocol === "http:" || protocol === "https:" || protocol === "data:") {
      return value;
    }
  }
  return null;
}

// Closed-tab stack for Ctrl/Cmd+Shift+T (LIFO, http(s) only, max 20).
const CLOSED_TAB_STACK_MAX = 20;
const closedTabStack: string[] = [];

function rememberClosedTab(tab: TabState): void {
  const url = tabUrl(tab);
  if (!isRestorableSessionUrl(url)) return;
  closedTabStack.push(url);
  if (closedTabStack.length > CLOSED_TAB_STACK_MAX) {
    closedTabStack.splice(0, closedTabStack.length - CLOSED_TAB_STACK_MAX);
  }
}

/** Reopen the most recently closed tab (new tab, selected). */
function reopenLastClosedTab(): TabState | null {
  const url = closedTabStack.pop();
  if (!url) return null;
  return createTab(url);
}

// Session restore: userData/session.json (0600), `{ urls, activeIndex }`.
const SESSION_MAX_URLS = 20;
const SESSION_SAVE_DEBOUNCE_MS = 500;

type SessionSnapshot = { urls: string[]; activeIndex: number };

function sessionFile(): string {
  return path.join(app.getPath("userData"), "session.json");
}

/** Session restore only keeps plain web pages: http/https, never about:blank. */
function isRestorableSessionUrl(raw: string): boolean {
  const value = String(raw || "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function collectSessionSnapshot(): SessionSnapshot {
  const urls: string[] = [];
  let activeIndex = 0;
  let activeKept = false;
  for (const tab of tabs) {
    const url = tabUrl(tab);
    if (!isRestorableSessionUrl(url)) continue;
    if (tab.id === activeTabId) {
      activeIndex = urls.length;
      activeKept = true;
    }
    urls.push(url);
    if (urls.length >= SESSION_MAX_URLS) break;
  }
  if (!activeKept) activeIndex = Math.min(activeIndex, Math.max(0, urls.length - 1));
  return { urls, activeIndex };
}

function saveSessionNow(): void {
  const file = sessionFile();
  const snapshot = collectSessionSnapshot();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  } catch (error: any) {
    console.error("[Session] Failed to save session:", error?.message || error);
  }
}

let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingSessionSave(): void {
  if (sessionSaveTimer !== null) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
}

function scheduleSessionSave(): void {
  cancelPendingSessionSave();
  sessionSaveTimer = setTimeout(() => {
    sessionSaveTimer = null;
    saveSessionNow();
  }, SESSION_SAVE_DEBOUNCE_MS);
}

function readSessionSnapshot(): SessionSnapshot | null {
  try {
    const raw = fs.readFileSync(sessionFile(), "utf8");
    const parsed: any = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const rawUrls: unknown[] = Array.isArray(parsed.urls) ? parsed.urls : [];
    const urls: string[] = [];
    for (const entry of rawUrls) {
      if (typeof entry !== "string") continue;
      const value = entry.trim();
      if (!isRestorableSessionUrl(value)) continue;
      urls.push(value);
      if (urls.length >= SESSION_MAX_URLS) break;
    }
    if (urls.length === 0) return null;
    const rawIndex =
      typeof parsed.activeIndex === "number" && Number.isFinite(parsed.activeIndex)
        ? Math.trunc(parsed.activeIndex)
        : 0;
    const activeIndex = clampInt(rawIndex, 0, urls.length - 1);
    return { urls, activeIndex };
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error("[Session] Failed to read session:", error?.message || error);
    }
    return null;
  }
}

/** Startup: restore the saved session unless disabled, else one blank tab. */
function restoreSessionOrCreateTab(): void {
  const disabled = process.env.AI_BROWSER_NO_RESTORE === "1";
  const snapshot = disabled ? null : readSessionSnapshot();
  if (!snapshot || snapshot.urls.length === 0) {
    createTab();
    return;
  }

  const createdIds: string[] = [];
  for (const url of snapshot.urls) {
    createdIds.push(createTab(url).id);
  }
  const wantedId = createdIds[snapshot.activeIndex] || createdIds[0];
  if (wantedId) selectTab(wantedId);
}

// Keyboard shortcuts (main-level, so they work while focus is in a page).

type ShortcutAction =
  | "new-tab"
  | "close-tab"
  | "reopen-tab"
  | "focus-url-bar"
  | "reload";

function shortcutForInput(input: Electron.Input): ShortcutAction | null {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat) return null;
  const record = input as unknown as Record<string, unknown>;
  const pressed = String(record["key"] || "").toLowerCase();
  if (pressed === "f5") return "reload";
  const mod = !!(input.control || input.meta);
  if (!mod) return null;
  const shift = !!input.shift;
  if (pressed === "t") return shift ? "reopen-tab" : "new-tab";
  if (shift) return null;
  if (pressed === "w") return "close-tab";
  if (pressed === "l") return "focus-url-bar";
  if (pressed === "r") return "reload";
  return null;
}

function sendFocusUrlBar(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("focus-url-bar");
  } catch (error: any) {
    console.error("[Shortcuts] focus-url-bar send failed:", error?.message || error);
  }
}

function handleShortcutInput(event: Electron.Event, input: Electron.Input): void {
  const action = shortcutForInput(input);
  if (!action) return;

  event.preventDefault();
  switch (action) {
    case "new-tab":
      createTab();
      break;
    case "close-tab": {
      const active = getActiveTab();
      if (active) closeTab(active.id);
      break;
    }
    case "reopen-tab":
      reopenLastClosedTab();
      break;
    case "focus-url-bar":
      sendFocusUrlBar();
      break;
    case "reload": {
      const wc = activeWebContents();
      if (wc) wc.reload();
      break;
    }
  }
}

/**
 * Resolve the target tab for a tool call: `args.tabId` when provided, else the
 * active tab. Unknown ids yield the shared unknown_tab error.
 */
function resolveTargetTab(
  args: Record<string, unknown>
):
  | { ok: true; tab: TabState }
  | { ok: false; error: ActionError } {
  const raw = args["tabId"];
  if (raw !== undefined && raw !== null && raw !== "") {
    const tabId = typeof raw === "string" ? raw.trim() : "";
    const tab = tabId ? getTab(tabId) : null;
    if (!tab) {
      return {
        ok: false,
        error: { code: "unknown_tab", message: "Unknown tab id" },
      };
    }
    return { ok: true, tab };
  }
  const active = getActiveTab();
  if (!active) {
    return {
      ok: false,
      error: { code: "no_page", message: "no browser view" },
    };
  }
  return { ok: true, tab: active };
}

/**
 * Send current page information to renderer
 */
async function sendPageInfo() {
  const tab = getActiveTab();
  if (!tab) return;

  try {
    const url = tab.view.webContents.getURL();
    const title = tab.view.webContents.getTitle();

    mainWindow?.webContents.send("page-info-updated", {
      url,
      title,
    });
  } catch (error) {
    console.error("Error getting page info:", error);
  }
}

/**
 * IPC Handlers
 */

// Navigation controls
function normalizeTargetUrl(url: string): string {
  let targetUrl = String(url || "").trim();

  if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
    // Check if it's a valid domain or search query
    if (targetUrl.includes(".") && !targetUrl.includes(" ")) {
      targetUrl = "https://" + targetUrl;
    } else {
      // Treat as search query (DuckDuckGo)
      targetUrl = `https://duckduckgo.com/?q=${encodeURIComponent(targetUrl)}`;
    }
  }
  return targetUrl;
}

const NAVIGATION_TIMEOUT_MS = 30_000;

type BrowserWebContents = WebContentsView["webContents"];

type NavigateResult = { ok: boolean; url: string; title: string };

type LoadOutcome = { ok: boolean; timedOut: boolean; error?: string };

/**
 * Run `trigger` and wait until the page finished loading.
 * Resolves on did-finish-load (or did-navigate-in-page for same-document
 * navigations), on a main-frame load failure, or after `timeoutMs`.
 * ERR_ABORTED (redirects, replaced loads, downloads) gets a short grace
 * period instead of failing outright.
 */
function awaitPageLoad(
  wc: BrowserWebContents,
  timeoutMs: number,
  trigger: () => void
): Promise<LoadOutcome> {
  return new Promise<LoadOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      timer = null;
      graceTimer = null;
      wc.removeListener("did-finish-load", onFinish);
      wc.removeListener("did-navigate-in-page", onInPage);
      wc.removeListener("did-fail-load", onFail);
    };

    const done = (outcome: LoadOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    function onFinish(): void {
      done({ ok: true, timedOut: false });
    }

    function onInPage(): void {
      done({ ok: true, timedOut: false });
    }

    function onFail(
      event: unknown,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean
    ): void {
      if (isMainFrame === false) return;
      if (errorCode === -3) {
        // ERR_ABORTED: redirect, replaced navigation or a download.
        if (graceTimer === null) {
          graceTimer = setTimeout(
            () => done({ ok: true, timedOut: false }),
            1500
          );
        }
        return;
      }
      done({
        ok: false,
        timedOut: false,
        error: errorDescription || "load failed (" + errorCode + ")",
      });
    }

    wc.on("did-finish-load", onFinish);
    wc.on("did-navigate-in-page", onInPage);
    wc.on("did-fail-load", onFail);
    timer = setTimeout(
      () => done({ ok: false, timedOut: true, error: "navigation timed out" }),
      timeoutMs
    );

    try {
      trigger();
    } catch (error: any) {
      done({
        ok: false,
        timedOut: false,
        error: error?.message || String(error),
      });
    }
  });
}

async function navigateInternal(
  url: string,
  tab?: TabState | null
): Promise<{ ok: boolean; url: string; title: string; error?: ActionError }> {
  const target = tab || getActiveTab();
  if (!target) {
    return {
      ok: false,
      url: "",
      title: "",
      error: { code: "no_page", message: "no browser view" },
    };
  }

  const targetUrl = normalizeTargetUrl(url);
  const wc = target.view.webContents;
  const outcome = await awaitPageLoad(wc, NAVIGATION_TIMEOUT_MS, () => {
    wc.loadURL(targetUrl).catch((error: any) => {
      // ERR_ABORTED on redirects is normal; log the rest
      console.error("[Nav] loadURL failed:", error?.message || error);
    });
  });

  let finalUrl = "";
  let title = "";
  try {
    finalUrl = wc.getURL() || "";
    title = wc.getTitle() || "";
  } catch {
    finalUrl = "";
    title = "";
  }

  if (outcome.ok) return { ok: true, url: finalUrl, title };
  if (outcome.timedOut) {
    return {
      ok: false,
      url: finalUrl,
      title,
      error: {
        code: "navigation_timeout",
        message: `Navigation timed out after ${NAVIGATION_TIMEOUT_MS / 1000}s`,
      },
    };
  }
  return {
    ok: false,
    url: finalUrl,
    title,
    error: { code: "internal", message: outcome.error || "navigation failed" },
  };
}

/**
 * Navigate the browser view and wait for the page to finish loading (30 s cap).
 */
async function navigateToUrl(
  url: string,
  tabId?: string
): Promise<NavigateResult> {
  const wanted = typeof tabId === "string" ? tabId.trim() : "";
  let tab: TabState | null = getActiveTab();
  if (wanted) {
    tab = getTab(wanted);
    if (!tab) return { ok: false, url: "", title: "" };
  }
  const result = await navigateInternal(url, tab);
  return { ok: result.ok, url: result.url, title: result.title };
}

ipcMain.handle("navigate-to", async (event, url: string, tabId?: string) =>
  navigateToUrl(url, tabId)
);

ipcMain.handle("navigate-back", async () => {
  const wc = activeWebContents();
  if (wc && wc.canGoBack()) {
    wc.goBack();
  }
});

ipcMain.handle("navigate-forward", async () => {
  const wc = activeWebContents();
  if (wc && wc.canGoForward()) {
    wc.goForward();
  }
});

ipcMain.handle("reload-page", async () => {
  const wc = activeWebContents();
  if (wc) wc.reload();
});

ipcMain.handle("stop-loading", async () => {
  const wc = activeWebContents();
  if (wc) wc.stop();
});

// Tab manager IPC (slice 3)
ipcMain.handle("tab-list", async () => tabsPayload());

ipcMain.handle("tab-new", async (event, url?: string) => {
  const tab = createTab();
  const wanted = typeof url === "string" ? url.trim() : "";
  if (wanted) {
    await navigateInternal(wanted, tab);
  }
  emitTabsUpdated();
  return { ...tabsPayload(), tabId: tab.id };
});

ipcMain.handle("tab-close", async (event, id: string) => {
  closeTab(typeof id === "string" ? id : "");
  return tabsPayload();
});

ipcMain.handle("tab-select", async (event, id: string) => {
  selectTab(typeof id === "string" ? id : "");
  return tabsPayload();
});

// Slice 6: tab reorder, reopen last closed, runtime layout
ipcMain.handle("tab-move", async (event, id: string, index: number) => {
  moveTab(typeof id === "string" ? id : "", typeof index === "number" ? index : NaN);
  return tabsPayload();
});

ipcMain.handle("tab-reopen", async () => {
  reopenLastClosedTab();
  return tabsPayload();
});

ipcMain.handle("layout-set", async (event, partial: any) =>
  applyLayoutPatch(partial)
);

// Page content extraction
async function extractPageContent(tab?: TabState | null): Promise<{
  url: string;
  title: string;
  content: string;
} | null> {
  const target = tab || getActiveTab();
  if (!target) return null;

  try {
    const url = target.view.webContents.getURL();
    // Nothing loaded yet: executeJavaScript never resolves on a blank view
    if (!url || url === "about:blank") return null;
    const title = target.view.webContents.getTitle();

    // Extract page text content
    const content = await Promise.race([
      target.view.webContents.executeJavaScript(`
      (function() {
        // Remove script and style elements
        const clone = document.body.cloneNode(true);
        const scripts = clone.querySelectorAll('script, style, noscript');
        scripts.forEach(el => el.remove());
        
        // Get text content
        let text = clone.textContent || clone.innerText || '';
        
        // Clean up whitespace
        text = text.replace(/\\s+/g, ' ').trim();
        
        // Limit to first 10000 characters to avoid huge payloads
        return text.substring(0, 10000);
      })();
    `),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("page read timed out")), 10000)
      ),
    ]);

    return { url, title, content };
  } catch (error) {
    console.error("Error extracting page content:", error);
    return null;
  }
}

ipcMain.handle("get-page-content", async () =>
  extractPageContent(getActiveTab())
);

// Get selected text
ipcMain.handle("get-selected-text", async () => {
  const wc = activeWebContents();
  if (!wc) return null;

  try {
    const selectedText = await wc.executeJavaScript(`
      window.getSelection().toString();
    `);

    return selectedText;
  } catch (error) {
    console.error("Error getting selected text:", error);
    return null;
  }
});

// Execute JavaScript in page (with user approval)
async function confirmAndRunScript(
  script: string,
  tabId?: string
): Promise<{
  success: boolean;
  result?: any;
  error?: string;
}> {
  const wantedTab = typeof tabId === "string" ? tabId.trim() : "";
  const target = wantedTab ? getTab(wantedTab) : getActiveTab();
  if (!target) {
    return {
      success: false,
      error: wantedTab ? "Unknown tab id" : "No browser view",
    };
  }

  try {
    // Security: Show confirmation dialog (always, for every caller including remote tools)
    const result = await dialog.showMessageBox(mainWindow!, {
      type: "warning",
      title: "Execute Script",
      message:
        "The AI wants to execute the following script on the current page:",
      detail: script,
      buttons: ["Cancel", "Execute"],
      defaultId: 0,
      cancelId: 0,
    });

    if (result.response !== 1) {
      return { success: false, error: "User cancelled" };
    }

    // Execute the script
    const execResult = await target.view.webContents.executeJavaScript(script);
    console.log("[Security] Script executed:", script);

    return { success: true, result: execResult };
  } catch (error: any) {
    console.error("Error executing script:", error);
    return { success: false, error: error.message };
  }
}

ipcMain.handle("execute-script", async (event, script: string) =>
  confirmAndRunScript(script)
);

/**
 * Page tool layer (slice 1)
 * Snapshot refs + a single action runner shared by IPC `page-action` and the
 * remote `POST /v1/tool` endpoint.
 */

type ActionError = { code: string; message: string };
type ActionOk = {
  ok: true;
  tool: string;
  url?: string;
  title?: string;
  data?: any;
  dialogs?: PageDialog[];
};
type ActionErr = {
  ok: false;
  tool: string;
  error: ActionError;
  dialogs?: PageDialog[];
};
type PageAction = ActionOk | ActionErr;

type SnapshotRef = {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  href?: string;
  box: { x: number; y: number; w: number; h: number };
};

type SnapshotOk = {
  ok: true;
  snapshotId: string;
  url: string;
  title: string;
  refs: SnapshotRef[];
  text: string;
  textLength: number;
};
type SnapshotErr = { ok: false; error: ActionError };
type SnapshotResult = SnapshotOk | SnapshotErr;

type RawSnapshot = {
  refs?: SnapshotRef[];
  text?: string;
  textLength?: number;
  url?: string;
  title?: string;
};

type ScriptResult = {
  found?: boolean;
  tag?: string;
  name?: string;
  ref?: string;
  clicked?: string;
  value?: string;
  submitted?: boolean;
  direction?: string;
  y?: number;
  notSelect?: boolean;
  optionMissing?: boolean;
};

type WaitProbe = {
  selector?: boolean | null;
  text?: boolean | null;
  textGone?: boolean | null;
};

type PageAccessOk = {
  ok: true;
  wc: BrowserWebContents;
  url: string;
  title: string;
  tab: TabState;
};
type PageAccessErr = { ok: false; error: ActionError };
type PageAccess = PageAccessOk | PageAccessErr;

// Snapshot bookkeeping (slice 3): refs are only valid for the snapshot that
// issued them, and snapshot state lives per tab (TabState.snapshotId /
// TabState.snapshotRefs). The counter stays global so ids are unique.
let snapshotCounter = 0;

// Slice 5: ref cap per snapshot, screenshot clip margin/size limit.
const MAX_SNAPSHOT_REFS = 200;
const SCREENSHOT_MARGIN_PX = 16;
const SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;

function shotsDir(): string {
  return path.join(app.getPath("userData"), "shots");
}

/** Next free `eN` number for refs assigned outside a full snapshot. */
function nextRefNumber(tab: TabState): number {
  let max = 0;
  for (const entry of tab.snapshotRefs) {
    const match = /^e(\d+)$/.exec(entry);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max + 1;
}

const KEY_CODES: Record<string, string> = {
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  pageup: "PageUp",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
  space: "Space",
};

/**
 * Helpers injected into the page before every tool script.
 */
const PAGE_JS_BASE = String.raw`
var __hSelector = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [contenteditable="true"], [onclick], summary';
function __hNorm(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}
/*
 * Slice 5: DFS over the document, open shadow roots (el.shadowRoot) and
 * same-origin frames (iframe.contentDocument), nested at most 3 deep and
 * bounded by an element budget. Cross-origin access throws and is swallowed.
 * The visitor (el, depth) returns true to stop the walk.
 */
function __hDeepElements(visit) {
  var budget = 6000;
  function walkRoot(root, depth) {
    if (!root || depth > 3 || budget <= 0) return false;
    var stack = [];
    var first = null;
    try { first = root.documentElement || null; } catch (err) { first = null; }
    if (first) {
      stack.push(first);
    } else {
      try {
        var tops = root.children || [];
        for (var t = tops.length - 1; t >= 0; t--) stack.push(tops[t]);
      } catch (err) {}
    }
    while (stack.length > 0) {
      if (budget <= 0) return false;
      var el = stack.pop();
      budget -= 1;
      var stop = false;
      try { stop = visit(el, depth) === true; } catch (err) { stop = false; }
      if (stop) return true;
      var shadow = null;
      try { shadow = el.shadowRoot || null; } catch (err) { shadow = null; }
      if (shadow && depth < 3) {
        if (walkRoot(shadow, depth + 1)) return true;
      }
      var tag = '';
      try { tag = String(el.tagName || '').toLowerCase(); } catch (err) { tag = ''; }
      if ((tag === 'iframe' || tag === 'frame') && depth < 3) {
        var frameDoc = null;
        try { frameDoc = el.contentDocument || null; } catch (err) { frameDoc = null; }
        if (frameDoc) {
          if (walkRoot(frameDoc, depth + 1)) return true;
        }
      }
      var kids = null;
      try { kids = el.children || null; } catch (err) { kids = null; }
      if (kids && kids.length) {
        for (var k = kids.length - 1; k >= 0; k--) stack.push(kids[k]);
      }
    }
    return false;
  }
  walkRoot(document, 0);
}
function __hMatches(el, selector) {
  try { return !!(el && el.matches && el.matches(selector)); } catch (err) { return false; }
}
function __sRole(el, tag) {
  var explicit = String(el.getAttribute('role') || '').toLowerCase();
  if (explicit === 'button' || explicit === 'link' || explicit === 'checkbox' || explicit === 'radio' || explicit === 'tab') return explicit;
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    var inputType = String(el.getAttribute('type') || 'text').toLowerCase();
    if (inputType === 'checkbox') return 'checkbox';
    if (inputType === 'radio') return 'radio';
    if (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image') return 'button';
    return 'textbox';
  }
  var editable = false;
  try { editable = el.isContentEditable === true || String(el.getAttribute('contenteditable') || '').toLowerCase() === 'true'; } catch (err) { editable = false; }
  if (editable) return 'textbox';
  if (el.hasAttribute && el.hasAttribute('onclick')) return 'button';
  return 'generic';
}
function __hInteractive() {
  var out = [];
  __hDeepElements(function (el) {
    if (__hMatches(el, __hSelector)) out.push(el);
    return false;
  });
  return out;
}
function __hVisible(el) {
  if (!el) return false;
  var rects = el.getClientRects();
  if (!rects || rects.length === 0) return false;
  var rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  var style = null;
  try { style = window.getComputedStyle(el); } catch (err) { style = null; }
  if (style) {
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    var opacity = parseFloat(style.opacity);
    if (!isNaN(opacity) && opacity === 0) return false;
  }
  return true;
}
function __hName(el) {
  if (!el) return '';
  var aria = el.getAttribute('aria-label');
  if (aria && __hNorm(aria)) return __hNorm(aria).slice(0, 80);
  var placeholder = el.getAttribute('placeholder');
  if (placeholder && __hNorm(placeholder)) return __hNorm(placeholder).slice(0, 80);
  var alt = el.getAttribute('alt');
  if (alt && __hNorm(alt)) return __hNorm(alt).slice(0, 80);
  var inner = '';
  try { inner = __hNorm(el.innerText || ''); } catch (err) { inner = ''; }
  if (inner) return inner.slice(0, 80);
  var title = el.getAttribute('title');
  if (title && __hNorm(title)) return __hNorm(title).slice(0, 80);
  var value = '';
  try { value = el.value == null ? '' : String(el.value); } catch (err) { value = ''; }
  return __hNorm(value).slice(0, 80);
}
/*
 * Box in top-document coordinates: nested frames add their frame offsets so
 * snapshot boxes and screenshot clips line up with the visible viewport.
 */
function __hAbsRect(el) {
  var rect = null;
  try { rect = el.getBoundingClientRect(); } catch (err) { rect = null; }
  if (!rect) return { x: 0, y: 0, w: 0, h: 0 };
  var x = rect.left;
  var y = rect.top;
  var win = null;
  try { win = el.ownerDocument ? el.ownerDocument.defaultView : null; } catch (err) { win = null; }
  var depth = 0;
  while (win && win !== window && depth < 4) {
    var frame = null;
    try { frame = win.frameElement || null; } catch (err) { frame = null; }
    if (!frame) break;
    var frameRect = null;
    try { frameRect = frame.getBoundingClientRect(); } catch (err) { frameRect = null; }
    if (!frameRect) break;
    x += frameRect.left + (frame.clientLeft || 0);
    y += frameRect.top + (frame.clientTop || 0);
    try { win = frame.ownerDocument ? frame.ownerDocument.defaultView : null; } catch (err) { win = null; }
    depth += 1;
  }
  return { x: x, y: y, w: rect.width, h: rect.height };
}
function __hClearRefs() {
  __hDeepElements(function (el) {
    try {
      if (el.hasAttribute && el.hasAttribute('data-hermes-ref')) el.removeAttribute('data-hermes-ref');
    } catch (err) {}
    return false;
  });
}
function __hRefEl(ref) {
  if (!ref) return null;
  var safe = String(ref).replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) return null;
  var found = null;
  __hDeepElements(function (el) {
    if (found) return true;
    var attr = null;
    try { attr = el.getAttribute ? el.getAttribute('data-hermes-ref') : null; } catch (err) { attr = null; }
    if (attr === safe) { found = el; return true; }
    return false;
  });
  return found;
}
function __hQueryFirst(selector) {
  if (!selector) return null;
  var out = null;
  __hDeepElements(function (el) {
    if (out) return true;
    if (__hMatches(el, selector)) { out = el; return true; }
    return false;
  });
  return out;
}
function __hResolve(args) {
  if (args && args.ref) return __hRefEl(args.ref);
  if (args && args.selector) {
    try { return __hQueryFirst(args.selector); } catch (err) { return null; }
  }
  if (args && args.text) {
    var needle = String(args.text).toLowerCase();
    var list = __hInteractive();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!__hVisible(el)) continue;
      var name = __hName(el);
      var bodyText = '';
      try { bodyText = __hNorm(el.innerText || el.textContent || ''); } catch (err) { bodyText = ''; }
      var hay = (name + ' ' + bodyText).toLowerCase();
      if (hay.indexOf(needle) !== -1) return el;
    }
  }
  return null;
}
`;

const SNAPSHOT_JS = String.raw`
var MAX_ELEMENTS = 200;
var maxText = 8000;
var wantedMax = __a ? __a.maxText : null;
if (typeof wantedMax === 'number' && isFinite(wantedMax)) {
  maxText = Math.max(1, Math.min(20000, Math.floor(wantedMax)));
}
function __sRole(el, tag) {
  var explicit = String(el.getAttribute('role') || '').toLowerCase();
  if (explicit === 'button' || explicit === 'link' || explicit === 'checkbox' || explicit === 'radio' || explicit === 'tab') return explicit;
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    var inputType = String(el.getAttribute('type') || 'text').toLowerCase();
    if (inputType === 'checkbox') return 'checkbox';
    if (inputType === 'radio') return 'radio';
    if (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image') return 'button';
    return 'textbox';
  }
  var editable = false;
  try { editable = el.isContentEditable === true || String(el.getAttribute('contenteditable') || '').toLowerCase() === 'true'; } catch (err) { editable = false; }
  if (editable) return 'textbox';
  if (el.hasAttribute && el.hasAttribute('onclick')) return 'button';
  return 'generic';
}
__hClearRefs();
var refs = [];
__hDeepElements(function (el) {
  if (refs.length >= MAX_ELEMENTS) return true;
  if (!__hMatches(el, __hSelector)) return false;
  if (!__hVisible(el)) return false;
  var tag = String(el.tagName || '').toLowerCase();
  var ref = 'e' + (refs.length + 1);
  try { el.setAttribute('data-hermes-ref', ref); } catch (err) {}
  var rect = __hAbsRect(el);
  var entry = {
    ref: ref,
    role: __sRole(el, tag),
    name: __hName(el),
    tag: tag,
    box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) }
  };
  if (tag === 'a') {
    var href = String(el.getAttribute('href') || '');
    if (href) entry.href = href;
  }
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    var fieldType = String(el.getAttribute('type') || '').toLowerCase();
    if (fieldType !== 'password' && fieldType !== 'hidden') {
      var val = '';
      try { val = el.value == null ? '' : String(el.value); } catch (err) { val = ''; }
      if (val) entry.value = val.slice(0, 200);
    }
  } else {
    var contentVal = '';
    try { contentVal = el.isContentEditable ? __hNorm(el.textContent || '') : ''; } catch (err) { contentVal = ''; }
    if (contentVal) entry.value = contentVal.slice(0, 200);
  }
  refs.push(entry);
  return false;
});
var fullText = '';
if (document.body) {
  try { fullText = __hNorm(document.body.innerText || document.body.textContent || ''); } catch (err) { fullText = ''; }
}
return {
  refs: refs,
  text: fullText.slice(0, maxText),
  textLength: fullText.length,
  url: String(location.href || ''),
  title: String(document.title || '')
};
`;

const CLICK_JS = String.raw`
var el = __hResolve(__a);
if (!el) return { found: false };
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (err) { try { el.scrollIntoView(); } catch (err2) {} }
if (typeof el.click === 'function') {
  el.click();
} else {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
}
var tag = String(el.tagName || '').toLowerCase();
var label = __hName(el);
var ref = el.getAttribute('data-hermes-ref') || '';
var clicked = (ref ? ref + ' ' : '') + tag + (label ? ' "' + label + '"' : '');
return { found: true, clicked: clicked, tag: tag, name: label, ref: ref };
`;

const TYPE_JS = String.raw`
var el = __hResolve({ ref: __a.ref, selector: __a.selector });
if (!el) return { found: false };
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (err) {}
try { el.focus({ preventScroll: true }); } catch (err) { try { el.focus(); } catch (err2) {} }
var text = __a.text == null ? '' : String(__a.text);
var clear = __a.clear === true;
var editable = false;
try { editable = el.isContentEditable === true || String(el.getAttribute('contenteditable') || '').toLowerCase() === 'true'; } catch (err) { editable = false; }
var tag = String(el.tagName || '').toLowerCase();
var value = '';
if (editable) {
  var currentText = String(el.textContent || '');
  value = clear ? text : currentText + text;
  el.textContent = value;
  try {
    var range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    var selection = window.getSelection();
    if (selection) { selection.removeAllRanges(); selection.addRange(range); }
  } catch (err) {}
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
} else {
  var existing = '';
  try { existing = el.value == null ? '' : String(el.value); } catch (err) { existing = ''; }
  value = clear ? text : existing + text;
  var ownerWindow = window;
  try { ownerWindow = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window; } catch (err) { ownerWindow = window; }
  var proto = null;
  if (tag === 'textarea' && ownerWindow.HTMLTextAreaElement) proto = ownerWindow.HTMLTextAreaElement.prototype;
  else if (tag === 'input' && ownerWindow.HTMLInputElement) proto = ownerWindow.HTMLInputElement.prototype;
  var applied = false;
  if (proto) {
    var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      try { descriptor.set.call(el, value); applied = true; } catch (err) { applied = false; }
    }
  }
  if (!applied) { try { el.value = value; } catch (err) {} }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
var finalValue = value;
if (editable) finalValue = String(el.textContent || '');
else { try { finalValue = el.value == null ? value : String(el.value); } catch (err) { finalValue = value; } }
if (__a.submit === true) {
  var form = null;
  try { form = el.form || (el.closest ? el.closest('form') : null); } catch (err) { form = null; }
  if (form && typeof form.requestSubmit === 'function') {
    try { form.requestSubmit(); } catch (err) {}
  } else {
    try {
      var keyInit = { key: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', keyInit));
      el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
      el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
    } catch (err) {}
  }
}
return {
  found: true,
  value: finalValue,
  submitted: __a.submit === true,
  tag: tag,
  name: __hName(el),
  ref: el.getAttribute('data-hermes-ref') || ''
};
`;

const HOVER_JS = String.raw`
var el = __hResolve({ ref: __a.ref, selector: __a.selector });
if (!el) return { found: false };
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (err) {}
try { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window })); } catch (err) {}
try { el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, view: window })); } catch (err) {}
try { el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window })); } catch (err) {}
return {
  found: true,
  tag: String(el.tagName || '').toLowerCase(),
  name: __hName(el),
  ref: el.getAttribute('data-hermes-ref') || ''
};
`;

const SCROLL_JS = String.raw`
var direction = String(__a.direction || 'down').toLowerCase();
var amount = 600;
if (typeof __a.amount === 'number' && isFinite(__a.amount)) amount = Math.abs(__a.amount);
if (direction === 'intoview') {
  var el = __hResolve({ ref: __a.ref, selector: __a.selector });
  if (!el) return { found: false };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (err) { try { el.scrollIntoView(); } catch (err2) {} }
  return {
    found: true,
    direction: direction,
    y: Math.round(window.scrollY || 0),
    tag: String(el.tagName || '').toLowerCase(),
    name: __hName(el),
    ref: el.getAttribute('data-hermes-ref') || ''
  };
}
if (direction === 'top') {
  window.scrollTo(0, 0);
} else if (direction === 'bottom') {
  var doc = document.documentElement;
  var height = Math.max(
    document.body ? document.body.scrollHeight : 0,
    document.body ? document.body.offsetHeight : 0,
    doc ? doc.scrollHeight : 0
  );
  window.scrollTo(0, height);
} else if (direction === 'up') {
  window.scrollBy(0, -amount);
} else {
  window.scrollBy(0, amount);
}
return { found: true, direction: direction, y: Math.round(window.scrollY || 0) };
`;

const SELECT_JS = String.raw`
var el = __hResolve({ ref: __a.ref, selector: __a.selector });
if (!el) return { found: false };
var tag = String(el.tagName || '').toLowerCase();
if (tag !== 'select') {
  return {
    found: true,
    notSelect: true,
    tag: tag,
    name: __hName(el),
    ref: el.getAttribute('data-hermes-ref') || ''
  };
}
var wanted = __a.value == null ? '' : String(__a.value);
var options = el.options ? Array.prototype.slice.call(el.options) : [];
var target = null;
for (var i = 0; i < options.length; i++) {
  if (String(options[i].value) === wanted) { target = options[i]; break; }
}
if (!target) {
  var wantedLower = wanted.toLowerCase();
  for (var j = 0; j < options.length; j++) {
    var label = __hNorm(options[j].textContent || options[j].label || '');
    if (label === wanted || label.toLowerCase() === wantedLower) { target = options[j]; break; }
  }
}
if (!target) {
  return {
    found: true,
    notSelect: false,
    optionMissing: true,
    tag: tag,
    name: __hName(el),
    value: '',
    ref: el.getAttribute('data-hermes-ref') || ''
  };
}
try {
  var ownerWindow = window;
  try { ownerWindow = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window; } catch (err) { ownerWindow = window; }
  var descriptor = ownerWindow.HTMLSelectElement ? Object.getOwnPropertyDescriptor(ownerWindow.HTMLSelectElement.prototype, 'value') : null;
  if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(el, target.value);
  else el.value = target.value;
} catch (err) { try { el.value = target.value; } catch (err2) {} }
try { target.selected = true; } catch (err) {}
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return {
  found: true,
  notSelect: false,
  optionMissing: false,
  tag: tag,
  name: __hName(el),
  value: String(el.value == null ? '' : el.value),
  ref: el.getAttribute('data-hermes-ref') || ''
};
`;

const HIGHLIGHT_JS = String.raw`
var el = __hResolve({ ref: __a.ref, selector: __a.selector });
if (!el) return { found: false };
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (err) {}
var prevOutline = el.style.outline;
var prevOffset = el.style.outlineOffset;
el.style.outline = '3px solid red';
el.style.outlineOffset = '2px';
setTimeout(function () {
  try {
    el.style.outline = prevOutline;
    el.style.outlineOffset = prevOffset;
  } catch (err) {}
}, 3000);
return {
  found: true,
  tag: String(el.tagName || '').toLowerCase(),
  name: __hName(el),
  ref: el.getAttribute('data-hermes-ref') || ''
};
`;

const SCREENSHOT_RECT_JS = String.raw`
var el = __hRefEl(__a.ref);
if (!el) return { found: false };
var rect = __hAbsRect(el);
return {
  found: true,
  rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
  viewport: { w: window.innerWidth || 0, h: window.innerHeight || 0 }
};
`;

const FIND_SELECTOR_JS = String.raw`
var selector = __a.selector == null ? '' : String(__a.selector);
var limit = __a.limit;
if (typeof limit !== 'number' || !isFinite(limit)) limit = 10;
limit = Math.max(1, Math.min(20, Math.floor(limit)));
var startRef = __a.startRef;
if (typeof startRef !== 'number' || !isFinite(startRef) || startRef < 1) startRef = 1;
var matches = [];
if (selector) {
  __hDeepElements(function (el) {
    if (matches.length >= limit) return true;
    if (!__hMatches(el, selector)) return false;
    var tag = String(el.tagName || '').toLowerCase();
    var ref = 'e' + (Math.floor(startRef) + matches.length);
    try { el.setAttribute('data-hermes-ref', ref); } catch (err) {}
    var text = '';
    try { text = __hNorm(el.innerText || el.textContent || ''); } catch (err) { text = ''; }
    var rect = __hAbsRect(el);
    matches.push({
      ref: ref,
      tag: tag,
      role: __sRole(el, tag),
      name: __hName(el),
      text: text.slice(0, 160),
      visible: __hVisible(el),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) }
    });
    return false;
  });
}
return { matches: matches };
`;

const FIND_TEXT_JS = String.raw`
var needle = __a.text == null ? '' : String(__a.text).toLowerCase();
var limit = __a.limit;
if (typeof limit !== 'number' || !isFinite(limit)) limit = 20;
limit = Math.max(1, Math.min(20, Math.floor(limit)));
var matches = [];
if (needle) {
  __hDeepElements(function (el) {
    if (matches.length >= limit) return true;
    if (!__hVisible(el)) return false;
    var tag = String(el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'html' || tag === 'body' || tag === 'head') return false;
    var text = '';
    try { text = __hNorm(el.innerText || el.textContent || ''); } catch (err) { text = ''; }
    if (!text) return false;
    var idx = text.toLowerCase().indexOf(needle);
    if (idx === -1) return false;
    var childMatch = false;
    try {
      var kids = el.children || [];
      for (var k = 0; k < kids.length; k++) {
        var kidText = '';
        try { kidText = __hNorm(kids[k].innerText || kids[k].textContent || ''); } catch (err) { kidText = ''; }
        if (kidText && kidText.toLowerCase().indexOf(needle) !== -1) { childMatch = true; break; }
      }
    } catch (err) { childMatch = false; }
    if (childMatch) return false;
    var start = Math.max(0, idx - 60);
    var context = text.slice(start, start + 160);
    if (start > 0) context = '...' + context;
    var ref = '';
    try { ref = el.getAttribute('data-hermes-ref') || ''; } catch (err) { ref = ''; }
    matches.push({ ref: ref, text: context.slice(0, 160), tag: tag });
    return false;
  });
}
return { matches: matches };
`;

const WAIT_PROBE_JS = String.raw`
var out = { selector: null, text: null, textGone: null };
if (__a.selector) {
  try { out.selector = !!document.querySelector(__a.selector); } catch (err) { out.selector = false; }
}
var body = document.body ? String(document.body.innerText || document.body.textContent || '') : '';
if (__a.text) {
  out.text = body.toLowerCase().indexOf(String(__a.text).toLowerCase()) !== -1;
}
if (__a.textGone) {
  out.textGone = body.toLowerCase().indexOf(String(__a.textGone).toLowerCase()) === -1;
}
return out;
`;

function buildPageCall(body: string, args: Record<string, unknown>): string {
  const payload = JSON.stringify(args || {});
  return `(function(__a){\n${PAGE_JS_BASE}\n${body}\n})(${payload})`;
}

function actionError(tool: string, code: string, message: string): ActionErr {
  return { ok: false, tool, error: { code, message } };
}

function getStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

function getNumberArg(
  args: Record<string, unknown>,
  key: string,
  fallback: number
): number {
  const value = args[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function getBoolArg(
  args: Record<string, unknown>,
  key: string,
  fallback: boolean
): boolean {
  const value = args[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function pageAccess(tab?: TabState | null): PageAccess {
  const target = tab || getActiveTab();
  if (!target) {
    return { ok: false, error: { code: "no_page", message: "no browser view" } };
  }
  let wc: BrowserWebContents | null = null;
  try {
    if (!target.view.webContents.isDestroyed()) wc = target.view.webContents;
  } catch {
    wc = null;
  }
  if (!wc) {
    return { ok: false, error: { code: "no_page", message: "no browser view" } };
  }
  let url = "";
  try {
    url = wc.getURL() || "";
  } catch {
    url = "";
  }
  if (!url || url === "about:blank") {
    return { ok: false, error: { code: "no_page", message: "no page loaded" } };
  }
  let title = "";
  try {
    title = wc.getTitle() || "";
  } catch {
    title = "";
  }
  return { ok: true, wc, url, title, tab: target };
}

function checkSnapshotArg(
  tab: TabState,
  args: Record<string, unknown>
): ActionError | null {
  const snapshotId = getStringArg(args, "snapshotId").trim();
  if (snapshotId && snapshotId !== (tab.snapshotId || "")) {
    return {
      code: "stale_ref",
      message: `Snapshot ${snapshotId} is stale; current snapshot is ${
        tab.snapshotId || "none"
      }`,
    };
  }
  return null;
}

function refError(tab: TabState, ref: string): ActionError | null {
  if (!/^e\d+$/.test(ref)) {
    return {
      code: "invalid_args",
      message: `Invalid ref "${ref}" (expected e1, e2, ...)`,
    };
  }
  if (!tab.snapshotId) {
    return {
      code: "stale_ref",
      message: "No snapshot yet — take a snapshot first",
    };
  }
  if (!tab.snapshotRefs.has(ref)) {
    return {
      code: "element_not_found",
      message: `Ref ${ref} is not in the current snapshot — take a new snapshot`,
    };
  }
  return null;
}

function missError(ref: string, selector: string, text: string): ActionError {
  if (ref) {
    return {
      code: "stale_ref",
      message: `Ref ${ref} is no longer on the page — take a new snapshot`,
    };
  }
  if (selector) {
    return {
      code: "element_not_found",
      message: `No element matches selector "${selector}"`,
    };
  }
  return {
    code: "element_not_found",
    message: `No interactive element matches text "${text.trim()}"`,
  };
}

async function execInPage(
  script: string,
  timeoutMs: number = 15000,
  tab?: TabState | null
): Promise<any> {
  const target = tab || getActiveTab();
  if (!target) return Promise.reject(new Error("no browser view"));
  const view = target.view;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result: any = await Promise.race([
      view.webContents.executeJavaScript(script),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("page script timed out")),
          timeoutMs
        );
      }),
    ]);
    return result;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Perceive the page: tag visible interactive elements with data-hermes-ref
 * (e1, e2, ... in DOM order) and return refs + visible text.
 */
async function takePageSnapshot(args?: {
  maxText?: number;
  tabId?: string;
}): Promise<SnapshotResult> {
  const wantedTabId =
    args && typeof args.tabId === "string" ? args.tabId.trim() : "";
  let target: TabState | null = null;
  if (wantedTabId) {
    target = getTab(wantedTabId);
    if (!target) {
      return {
        ok: false,
        error: { code: "unknown_tab", message: "Unknown tab id" },
      };
    }
  } else {
    target = getActiveTab();
    if (!target) {
      return {
        ok: false,
        error: { code: "no_page", message: "no browser view" },
      };
    }
  }
  if (!target) {
    return { ok: false, error: { code: "no_page", message: "no browser view" } };
  }
  const access = pageAccess(target);
  if (!access.ok) return { ok: false, error: access.error };

  const maxTextRaw =
    args && typeof args.maxText === "number" && Number.isFinite(args.maxText)
      ? args.maxText
      : 8000;
  const maxText = Math.min(Math.max(Math.floor(maxTextRaw), 1), 20000);

  let data: RawSnapshot | null = null;
  try {
    data = (await execInPage(
      buildPageCall(SNAPSHOT_JS, { maxText }),
      15000,
      target
    )) as RawSnapshot | null;
  } catch (error: any) {
    return {
      ok: false,
      error: { code: "internal", message: error?.message || "snapshot failed" },
    };
  }
  if (!data) {
    return {
      ok: false,
      error: { code: "internal", message: "Snapshot returned no data" },
    };
  }

  snapshotCounter += 1;
  const snapshotId = `s${snapshotCounter}`;
  target.snapshotId = snapshotId;

  const refs: SnapshotRef[] = Array.isArray(data.refs) ? data.refs : [];
  target.snapshotRefs = new Set<string>(refs.map((entry) => entry.ref));

  const text = typeof data.text === "string" ? data.text : "";
  const textLength =
    typeof data.textLength === "number" ? data.textLength : text.length;
  const title = typeof data.title === "string" && data.title ? data.title : access.title;
  const url = typeof data.url === "string" && data.url ? data.url : access.url;

  return { ok: true, snapshotId, url, title, refs, text, textLength };
}

/**
 * Permission policy (slice 2)
 * ONE permission layer for every page tool, shared by IPC `page-action` and the
 * remote `POST /v1/tool` endpoint: tool tiers, native dialogs, a per-session
 * allowlist keyed by (tool, host), and a JSONL audit log of every decision.
 */

type ToolTier = "read_only" | "state_changing" | "sensitive";

const READ_ONLY_TOOLS: string[] = [
  "snapshot",
  "read_page",
  "wait_for",
  "scroll",
  "hover",
  "highlight",
  "screenshot",
  "find",
  "console",
  "network",
];

const STATE_CHANGING_TOOLS: string[] = [
  "click",
  "type",
  "press_key",
  "navigate",
  "search",
  "go_back",
  "go_forward",
  "reload",
  "select_option",
];

const SENSITIVE_TOOLS: string[] = ["script", "upload_file"];

function toolTier(
  tool: string,
  args?: Record<string, unknown>
): ToolTier | null {
  if (tool === "tabs") {
    // `tabs list` is read-only; new/close/select change state (and prompt).
    const op = args ? getStringArg(args, "op").trim().toLowerCase() : "";
    return !op || op === "list" ? "read_only" : "state_changing";
  }
  if (READ_ONLY_TOOLS.indexOf(tool) !== -1) return "read_only";
  if (STATE_CHANGING_TOOLS.indexOf(tool) !== -1) return "state_changing";
  if (SENSITIVE_TOOLS.indexOf(tool) !== -1) return "sensitive";
  return null;
}

type PermissionSource = "renderer" | "remote";
type AuditDecision =
  | "auto"
  | "allowed"
  | "denied"
  | "rule"
  | "approval_timeout";

type PageActionOptions = { auto?: boolean };
type RunPageActionOptions = { auto?: boolean; source?: PermissionSource };

type AuditEntry = {
  ts: string;
  source: PermissionSource;
  tool: string;
  argsPreview: string;
  pageUrl: string;
  host: string;
  decision: AuditDecision;
};

const APPROVAL_TIMEOUT_MS = 180_000;
const AUDIT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const AUDIT_TAIL_LINES = 100;
const ARGS_PREVIEW_DIALOG_CHARS = 600;
const ARGS_PREVIEW_AUDIT_CHARS = 400;

// Slice 5: persistent per-site rules, JSON `{"<tool>|<host>": true}` in
// userData/permission-rules.json (0600). The old session-only allowlist is gone.
const permissionRules = new Map<string, true>();
let permissionRulesLoaded = false;

function permissionRulesFile(): string {
  return path.join(app.getPath("userData"), "permission-rules.json");
}

function ruleKey(tool: string, host: string): string {
  return `${tool}|${host.toLowerCase()}`;
}

function loadPermissionRules(): void {
  permissionRulesLoaded = true;
  permissionRules.clear();
  try {
    const raw = fs.readFileSync(permissionRulesFile(), "utf8");
    const parsed: any = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const rule of Object.keys(parsed)) {
      if (parsed[rule] === true) permissionRules.set(rule, true);
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error(
        "[Permissions] Failed to load permission rules:",
        error?.message || error
      );
    }
  }
}

function ensurePermissionRulesLoaded(): void {
  if (!permissionRulesLoaded) loadPermissionRules();
}

function savePermissionRules(): void {
  const file = permissionRulesFile();
  const out: Record<string, boolean> = {};
  for (const rule of permissionRules.keys()) out[rule] = true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  } catch (error: any) {
    console.error(
      "[Permissions] Failed to save permission rules:",
      error?.message || error
    );
  }
}

function addPermissionRule(tool: string, host: string): void {
  if (!tool || !host) return;
  ensurePermissionRulesLoaded();
  permissionRules.set(ruleKey(tool, host), true);
  savePermissionRules();
}

function hasPermissionRule(tool: string, host: string): boolean {
  if (!tool || !host) return false;
  ensurePermissionRulesLoaded();
  return permissionRules.has(ruleKey(tool, host));
}

function revokePermissionRule(rule: string): boolean {
  if (!rule) return false;
  ensurePermissionRulesLoaded();
  if (!permissionRules.has(rule)) return false;
  permissionRules.delete(rule);
  savePermissionRules();
  return true;
}

function listPermissionRules(): { key: string; tool: string; host: string }[] {
  ensurePermissionRulesLoaded();
  const rules: { key: string; tool: string; host: string }[] = [];
  for (const rule of permissionRules.keys()) {
    const sep = rule.indexOf("|");
    rules.push({
      key: rule,
      tool: sep === -1 ? rule : rule.slice(0, sep),
      host: sep === -1 ? "" : rule.slice(sep + 1),
    });
  }
  rules.sort((a, b) => a.key.localeCompare(b.key));
  return rules;
}

function hostFromUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname || "";
  } catch {
    return "";
  }
}

function currentPageUrl(tab?: TabState | null): string {
  const target = tab || getActiveTab();
  if (!target) return "";
  try {
    return target.view.webContents.getURL() || "";
  } catch {
    return "";
  }
}

/**
 * Never write secrets/keys to the audit log or dialogs: redact secret-looking
 * JSON fields, then cap the preview.
 */
function redactAndCap(text: string, cap: number): string {
  const redacted = text.replace(
    /("[^"]*(?:password|passwd|secret|token|apikey|api_key|authorization|cookie)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[redacted]"'
  );
  return redacted.length > cap ? redacted.slice(0, cap) : redacted;
}

function previewArgs(
  args: Record<string, unknown>,
  cap: number,
  pretty: boolean = false
): string {
  let text = "";
  try {
    text = pretty ? JSON.stringify(args || {}, null, 2) : JSON.stringify(args || {});
  } catch {
    text = "[unserializable arguments]";
  }
  if (typeof text !== "string") text = String(text);
  return redactAndCap(text, cap);
}

function auditLogFile(): string {
  return path.join(app.getPath("userData"), "audit-log.jsonl");
}

/** Rotate the audit log to `audit-log.jsonl.1` (overwrite) when > 2 MB. */
function rotateAuditLogIfNeeded(file: string): void {
  try {
    const stats = fs.statSync(file);
    if (stats.size <= AUDIT_LOG_MAX_BYTES) return;
    const rotated = `${file}.1`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      /* best effort */
    }
    fs.renameSync(file, rotated);
  } catch {
    /* no log yet or unreadable — nothing to rotate */
  }
}

function appendAuditRecord(record: Record<string, unknown>): void {
  const file = auditLogFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateAuditLogIfNeeded(file);
    fs.appendFileSync(file, JSON.stringify(record) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort (e.g. filesystems without POSIX modes) */
    }
  } catch (error: any) {
    console.error("[Audit] Failed to write audit log:", error?.message || error);
  }
}

function appendAuditEntry(entry: AuditEntry): void {
  appendAuditRecord(entry as unknown as Record<string, unknown>);
}

/**
 * Typed text may be a password or a card number: never persist it to the log.
 */
function auditArgsFor(
  tool: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (tool !== "type") return args;
  const copy: Record<string, unknown> = { ...args };
  const typed = copy["text"];
  if (typeof typed === "string") {
    copy["text"] = `[${typed.length} chars omitted]`;
  }
  return copy;
}

function recordAudit(
  tool: string,
  args: Record<string, unknown>,
  source: PermissionSource,
  decision: AuditDecision,
  pageUrl: string,
  host: string
): void {
  appendAuditEntry({
    ts: new Date().toISOString(),
    source,
    tool,
    argsPreview: previewArgs(auditArgsFor(tool, args), ARGS_PREVIEW_AUDIT_CHARS),
    pageUrl,
    host,
    decision,
  });
}

async function readAuditTail(): Promise<{ lines: string[] }> {
  try {
    const raw = await fs.promises.readFile(auditLogFile(), "utf8");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== "");
    return { lines: lines.slice(-AUDIT_TAIL_LINES) };
  } catch {
    return { lines: [] };
  }
}

/** One-line human description of a state-changing tool for the dialog. */
function describeAction(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case "click": {
      const target =
        getStringArg(args, "text").trim() ||
        getStringArg(args, "selector").trim() ||
        getStringArg(args, "ref").trim();
      return target ? `click "${target}"` : "click on the page";
    }
    case "type": {
      const target =
        getStringArg(args, "ref").trim() || getStringArg(args, "selector").trim();
      // Never echo the typed text: it may be a password.
      return target ? `type text into ${target}` : "type text into the page";
    }
    case "press_key": {
      const key = getStringArg(args, "key").trim();
      return key ? `press the ${key} key` : "press a key";
    }
    case "navigate": {
      const url = getStringArg(args, "url").trim();
      return url ? `navigate to ${url}` : "navigate to another page";
    }
    case "search": {
      const query = getStringArg(args, "query").trim();
      return query ? `search for "${query}"` : "search the web";
    }
    case "go_back":
      return "go back in the history";
    case "go_forward":
      return "go forward in the history";
    case "reload":
      return "reload the page";
    case "select_option": {
      const value = getStringArg(args, "value").trim();
      return value ? `select "${value}" in a dropdown` : "select a dropdown option";
    }
    case "upload_file": {
      const file = getStringArg(args, "path").trim();
      const targetRef = getStringArg(args, "ref").trim();
      return file
        ? `upload ${path.basename(file)} to ${targetRef || "the page"}`
        : "upload a file to the page";
    }
    case "tabs": {
      const op = getStringArg(args, "op").trim().toLowerCase() || "list";
      return op === "list"
        ? "list the open browser tabs"
        : `manage browser tabs (${op})`;
    }
    default:
      return `run ${tool} on the page`;
  }
}

type ApprovalReply = { response: number; checkboxChecked: boolean };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout: Promise<T | null> = new Promise<T | null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  const racy: Promise<T | null> = promise.then((value: T): T | null => value);
  return Promise.race<T | null>([racy, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function requestActionApproval(
  tool: string,
  args: Record<string, unknown>,
  pageUrl: string,
  host: string
): Promise<{ allowed: boolean; decision: AuditDecision }> {
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: `Permission — ${tool}`,
    message: `The AI wants to ${describeAction(tool, args)}`,
    detail: `Arguments: ${previewArgs(
      args,
      ARGS_PREVIEW_DIALOG_CHARS,
      true
    )}\nCurrent page: ${pageUrl || "(none)"}`,
    buttons: ["Deny", "Allow"],
    defaultId: 0,
    cancelId: 0,
  };
  if (host) {
    options.checkboxLabel = `Always allow ${tool} on ${host}`;
    options.checkboxChecked = false;
  }

  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const dialogPromise: Promise<ApprovalReply> = (parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options)
  ).then((result) => ({
    response: result.response,
    checkboxChecked: result.checkboxChecked === true,
  }));

  const reply = await withTimeout(dialogPromise, APPROVAL_TIMEOUT_MS);
  if (!reply) {
    console.warn(
      `[Permission] ${tool} approval timed out after ${APPROVAL_TIMEOUT_MS} ms`
    );
    return { allowed: false, decision: "approval_timeout" };
  }
  if (reply.response === 1) {
    if (reply.checkboxChecked && host) {
      addPermissionRule(tool, host);
    }
    return { allowed: true, decision: "allowed" };
  }
  return { allowed: false, decision: "denied" };
}

type PermissionOutcome =
  | { allowed: true; decision: AuditDecision }
  | { allowed: false; decision: AuditDecision; error: ActionError };

async function authorizePageAction(
  tool: string,
  tier: ToolTier,
  args: Record<string, unknown>,
  options: RunPageActionOptions,
  pageUrl: string,
  host: string
): Promise<PermissionOutcome> {
  if (tier === "read_only") {
    return { allowed: true, decision: "auto" };
  }
  if (tier === "sensitive") {
    // `script` (confirmAndRunScript) and `upload_file` (upload dialog) always
    // confirm in their own tool case: never auto, never a rule.
    return { allowed: true, decision: "allowed" };
  }
  // STATE_CHANGING: auto toggle, then a persistent rule, then native dialog.
  if (options.auto === true) {
    return { allowed: true, decision: "auto" };
  }
  if (host && hasPermissionRule(tool, host)) {
    return { allowed: true, decision: "rule" };
  }
  const approval = await requestActionApproval(tool, args, pageUrl, host);
  if (approval.allowed) {
    return { allowed: true, decision: approval.decision };
  }
  if (approval.decision === "approval_timeout") {
    return {
      allowed: false,
      decision: "approval_timeout",
      error: { code: "approval_timeout", message: "Approval timed out" },
    };
  }
  return {
    allowed: false,
    decision: "denied",
    error: { code: "user_denied", message: "Denied by user" },
  };
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Finds the element carrying `data-hermes-ref="<ref>"` the same way the page
 * helpers do (document, open shadow roots, same-origin frames, depth <= 3).
 * Runs through the debugger protocol so it yields an objectId.
 */
const UPLOAD_FIND_REF_JS = String.raw`(function(){
  var ref = __REF__;
  var found = null;
  var budget = 6000;
  function walkRoot(root, depth) {
    if (!root || depth > 3 || budget <= 0 || found) return;
    var stack = [];
    var first = null;
    try { first = root.documentElement || null; } catch (err) { first = null; }
    if (first) {
      stack.push(first);
    } else {
      try {
        var tops = root.children || [];
        for (var t = tops.length - 1; t >= 0; t--) stack.push(tops[t]);
      } catch (err) {}
    }
    while (stack.length > 0 && budget > 0 && !found) {
      budget -= 1;
      var el = stack.pop();
      try {
        if (el.getAttribute && el.getAttribute('data-hermes-ref') === ref) { found = el; return; }
      } catch (err) {}
      var shadow = null;
      try { shadow = el.shadowRoot || null; } catch (err) { shadow = null; }
      if (shadow && depth < 3) { walkRoot(shadow, depth + 1); if (found) return; }
      var tag = '';
      try { tag = String(el.tagName || '').toLowerCase(); } catch (err) { tag = ''; }
      if ((tag === 'iframe' || tag === 'frame') && depth < 3) {
        var frameDoc = null;
        try { frameDoc = el.contentDocument || null; } catch (err) { frameDoc = null; }
        if (frameDoc) { walkRoot(frameDoc, depth + 1); if (found) return; }
      }
      var kids = null;
      try { kids = el.children || null; } catch (err) { kids = null; }
      if (kids && kids.length) {
        for (var k = kids.length - 1; k >= 0; k--) stack.push(kids[k]);
      }
    }
  }
  walkRoot(document, 0);
  return found;
})()`;

/** upload_file always asks: no auto, no rules, no allowlist. */
async function requestUploadApproval(
  filePath: string,
  sizeBytes: number,
  targetUrl: string,
  targetHost: string
): Promise<{ allowed: boolean; decision: AuditDecision }> {
  const base = path.basename(filePath);
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: "Permission — upload_file",
    message: `The AI wants to upload ${base} to this page`,
    detail: `File: ${base} (${sizeBytes} bytes)\nPath: ${filePath}\nTarget host: ${
      targetHost || "(unknown)"
    }\nCurrent page: ${targetUrl || "(none)"}`,
    buttons: ["Deny", "Allow"],
    defaultId: 0,
    cancelId: 0,
  };
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const dialogPromise: Promise<ApprovalReply> = (parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options)
  ).then((result) => ({
    response: result.response,
    checkboxChecked: false,
  }));
  const reply = await withTimeout(dialogPromise, APPROVAL_TIMEOUT_MS);
  if (!reply) {
    console.warn(
      `[Permission] upload_file approval timed out after ${APPROVAL_TIMEOUT_MS} ms`
    );
    return { allowed: false, decision: "approval_timeout" };
  }
  if (reply.response === 1) return { allowed: true, decision: "allowed" };
  return { allowed: false, decision: "denied" };
}

type UploadOutcome = { ok: true } | { ok: false; error: ActionError };

/**
 * Set the files of the file input identified by `ref` through the debugger
 * protocol (Runtime.evaluate -> objectId -> DOM.setFileInputFiles), detaching
 * in `finally`.
 */
async function setFileInputFiles(
  wc: BrowserWebContents,
  ref: string,
  filePath: string
): Promise<UploadOutcome> {
  let attached = false;
  try {
    try {
      wc.debugger.attach("1.3");
      attached = true;
    } catch (error: any) {
      const message = String(error?.message || error);
      if (message.indexOf("Already attached") === -1) {
        return {
          ok: false,
          error: {
            code: "internal",
            message: `Debugger attach failed: ${message}`,
          },
        };
      }
    }

    const safeRef = ref.replace(/[^A-Za-z0-9_-]/g, "");
    const expression = UPLOAD_FIND_REF_JS.replace(
      "__REF__",
      JSON.stringify(safeRef)
    );
    const found: any = await wc.debugger.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: false,
    });
    const objectId =
      found && found.result && typeof found.result.objectId === "string"
        ? found.result.objectId
        : "";
    if (!objectId) {
      return {
        ok: false,
        error: {
          code: "not_file_input",
          message: `Ref ${ref} is no longer on the page — take a new snapshot`,
        },
      };
    }

    const check: any = await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration:
        "function(){ var tag = String(this.tagName || '').toLowerCase(); var type = String(this.type || '').toLowerCase(); return tag === 'input' && type === 'file'; }",
      returnByValue: true,
    });
    const isFileInput = !!(check && check.result && check.result.value === true);
    if (!isFileInput) {
      return {
        ok: false,
        error: {
          code: "not_file_input",
          message: `Ref ${ref} is not a file input`,
        },
      };
    }

    try {
      await wc.debugger.sendCommand("DOM.enable");
    } catch {
      /* not required on every protocol version */
    }
    await wc.debugger.sendCommand("DOM.setFileInputFiles", {
      objectId,
      files: [filePath],
    });
    return { ok: true };
  } catch (error: any) {
    return {
      ok: false,
      error: {
        code: "internal",
        message: error?.message || "Failed to set the file input",
      },
    };
  } finally {
    if (attached) {
      try {
        wc.debugger.detach();
      } catch {
        /* already detached */
      }
    }
  }
}

/**
 * Slice 5: rules are keyed by the host the tool is about. navigate and search
 * use the target URL's host (fallback: current page host); every other tool
 * keeps the current page host.
 */
function permissionHostFor(
  tool: string,
  args: Record<string, unknown>,
  pageHost: string
): string {
  if (tool === "navigate") {
    const url = getStringArg(args, "url").trim();
    if (url) {
      const direct = hostFromUrl(url);
      if (direct) return direct;
      const normalized = hostFromUrl(normalizeTargetUrl(url));
      if (normalized) return normalized;
    }
    return pageHost;
  }
  if (tool === "search") {
    const query = getStringArg(args, "query").trim();
    if (query) {
      const target = hostFromUrl(
        `https://duckduckgo.com/?q=${encodeURIComponent(query)}`
      );
      if (target) return target;
    }
    return pageHost;
  }
  return pageHost;
}

/**
 * Single entry point for page tools: used by IPC `page-action` and the remote
 * `POST /v1/tool` endpoint. Every decision passes through authorizePageAction
 * and is written to the audit log.
 */
async function runPageActionCore(
  tool: string,
  args?: Record<string, unknown>,
  opts?: RunPageActionOptions
): Promise<PageAction> {
  const name = typeof tool === "string" ? tool.trim() : "";
  if (!name) return actionError("", "invalid_args", "tool is required");

  const a: Record<string, unknown> =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};

  const source: PermissionSource =
    opts && opts.source === "remote" ? "remote" : "renderer";
  const autoRequested = !!opts && opts.auto === true;

  try {
    const tier = toolTier(name, a);
    if (!tier) {
      return actionError(name, "unknown_tool", `Unknown tool: ${name}`);
    }

    // Slice 3: resolve the target tab (args.tabId, else the active tab).
    const resolvedTab = resolveTargetTab(a);
    if (!resolvedTab.ok) {
      return { ok: false, tool: name, error: resolvedTab.error };
    }
    const tab = resolvedTab.tab;

    const pageUrl = currentPageUrl(tab);
    const host = permissionHostFor(name, a, hostFromUrl(pageUrl));
    const outcome = await authorizePageAction(
      name,
      tier,
      a,
      { auto: autoRequested, source },
      pageUrl,
      host
    );
    if (!outcome.allowed) {
      recordAudit(name, a, source, outcome.decision, pageUrl, host);
      return { ok: false, tool: name, error: outcome.error };
    }
    // `script` records its own outcome after confirmAndRunScript.
    if (tier !== "sensitive") {
      recordAudit(name, a, source, outcome.decision, pageUrl, host);
    }

    switch (name) {
      case "navigate": {
        const url = getStringArg(a, "url").trim();
        if (!url) return actionError(name, "invalid_args", "url is required");
        const result = await navigateInternal(url, tab);
        if (!result.ok) {
          return actionError(
            name,
            result.error?.code || "internal",
            result.error?.message || "navigation failed"
          );
        }
        return {
          ok: true,
          tool: name,
          url: result.url,
          title: result.title,
          data: { url: result.url, title: result.title },
        };
      }

      case "search": {
        const query = getStringArg(a, "query").trim();
        if (!query) {
          return actionError(name, "invalid_args", "query is required");
        }
        const searchUrl = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
        const result = await navigateInternal(searchUrl, tab);
        if (!result.ok) {
          return actionError(
            name,
            result.error?.code || "internal",
            result.error?.message || "navigation failed"
          );
        }
        return {
          ok: true,
          tool: name,
          url: result.url,
          title: result.title,
          data: { url: result.url, title: result.title, query },
        };
      }

      case "go_back":
      case "go_forward": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const canMove =
          name === "go_back" ? wc.canGoBack() : wc.canGoForward();
        if (!canMove) {
          return {
            ok: true,
            tool: name,
            url: access.url,
            title: access.title,
            data: { url: access.url, title: access.title, moved: false },
          };
        }
        const outcome = await awaitPageLoad(wc, NAVIGATION_TIMEOUT_MS, () => {
          if (name === "go_back") wc.goBack();
          else wc.goForward();
        });
        let url = access.url;
        let title = access.title;
        try {
          url = wc.getURL() || url;
          title = wc.getTitle() || title;
        } catch {
          /* keep previous values */
        }
        if (outcome.timedOut) {
          return actionError(name, "navigation_timeout", "Navigation timed out");
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { url, title, moved: true },
        };
      }

      case "reload": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const outcome = await awaitPageLoad(wc, NAVIGATION_TIMEOUT_MS, () => {
          wc.reload();
        });
        let url = access.url;
        let title = access.title;
        try {
          url = wc.getURL() || url;
          title = wc.getTitle() || title;
        } catch {
          /* keep previous values */
        }
        if (outcome.timedOut) {
          return actionError(name, "navigation_timeout", "Reload timed out");
        }
        return { ok: true, tool: name, url, title, data: { url, title } };
      }

      case "read_page": {
        const page = await extractPageContent(tab);
        if (!page) {
          return actionError(name, "no_page", "no page loaded");
        }
        return {
          ok: true,
          tool: name,
          url: page.url,
          title: page.title,
          data: { url: page.url, title: page.title, content: page.content },
        };
      }

      case "snapshot": {
        const snap = await takePageSnapshot({
          maxText: getNumberArg(a, "maxText", 8000),
          tabId: tab.id,
        });
        if (!snap.ok) {
          return actionError(name, snap.error.code, snap.error.message);
        }
        return {
          ok: true,
          tool: name,
          url: snap.url,
          title: snap.title,
          data: {
            snapshotId: snap.snapshotId,
            url: snap.url,
            title: snap.title,
            refs: snap.refs,
            text: snap.text,
            textLength: snap.textLength,
          },
        };
      }

      case "click": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        const text = getStringArg(a, "text");
        const snapErr = checkSnapshotArg(tab, a);
        if (snapErr) return actionError(name, snapErr.code, snapErr.message);
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        if (!ref && !selector && !text.trim()) {
          return actionError(
            name,
            "invalid_args",
            "ref, selector or text is required"
          );
        }
        const res = (await execInPage(
          buildPageCall(CLICK_JS, { ref, selector, text: text.trim() }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, text);
          return actionError(name, miss.code, miss.message);
        }
        await sleep(300);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: {
            clicked: res.clicked || res.name || res.tag || "",
            url,
            title,
          },
        };
      }

      case "type": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        const textValue = a["text"];
        if (typeof textValue !== "string") {
          return actionError(name, "invalid_args", "text is required");
        }
        const clear = getBoolArg(a, "clear", false);
        const submit = getBoolArg(a, "submit", false);
        const snapErr = checkSnapshotArg(tab, a);
        if (snapErr) return actionError(name, snapErr.code, snapErr.message);
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        if (!ref && !selector) {
          return actionError(
            name,
            "invalid_args",
            "ref or selector is required"
          );
        }
        const res = (await execInPage(
          buildPageCall(TYPE_JS, { ref, selector, text: textValue, clear, submit }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, "");
          return actionError(name, miss.code, miss.message);
        }
        await sleep(submit ? 500 : 200);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: {
            value: res.value || "",
            url,
            title,
            submitted: res.submitted === true,
          },
        };
      }

      case "press_key": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const rawKey = getStringArg(a, "key").trim();
        if (!rawKey) {
          return actionError(name, "invalid_args", "key is required");
        }
        const mapped = KEY_CODES[rawKey.toLowerCase()];
        const keyCode =
          mapped || (rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
        const wc = access.wc;
        wc.sendInputEvent({ type: "keyDown", keyCode });
        wc.sendInputEvent({ type: "keyUp", keyCode });
        await sleep(200);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { key: rawKey, keyCode, url, title },
        };
      }

      case "scroll": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const allowed = ["up", "down", "top", "bottom", "intoview"];
        const direction =
          getStringArg(a, "direction").trim().toLowerCase() || "down";
        if (allowed.indexOf(direction) === -1) {
          return actionError(
            name,
            "invalid_args",
            `direction must be one of ${allowed.join(", ")}`
          );
        }
        const amount = Math.abs(getNumberArg(a, "amount", 600));
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        if (direction === "intoview" && !ref && !selector) {
          return actionError(
            name,
            "invalid_args",
            "scroll intoView needs ref or selector"
          );
        }
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        const res = (await execInPage(
          buildPageCall(SCROLL_JS, { direction, amount, ref, selector }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, "");
          return actionError(name, miss.code, miss.message);
        }
        await sleep(150);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: {
            direction,
            y: typeof res.y === "number" ? res.y : 0,
            url,
            title,
          },
        };
      }

      case "hover": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        if (!ref && !selector) {
          return actionError(
            name,
            "invalid_args",
            "ref or selector is required"
          );
        }
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        const res = (await execInPage(
          buildPageCall(HOVER_JS, { ref, selector }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, "");
          return actionError(name, miss.code, miss.message);
        }
        await sleep(150);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { hovered: res.name || res.tag || "", url, title },
        };
      }

      case "select_option": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        const value = a["value"];
        if (typeof value !== "string") {
          return actionError(name, "invalid_args", "value is required");
        }
        if (!ref && !selector) {
          return actionError(
            name,
            "invalid_args",
            "ref or selector is required"
          );
        }
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        const res = (await execInPage(
          buildPageCall(SELECT_JS, { ref, selector, value }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, "");
          return actionError(name, miss.code, miss.message);
        }
        if (res.notSelect) {
          return actionError(
            name,
            "invalid_args",
            `Element is not a <select> (tag: ${res.tag || "unknown"})`
          );
        }
        if (res.optionMissing) {
          return actionError(
            name,
            "element_not_found",
            `No <option> matches "${value}"`
          );
        }
        await sleep(150);
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { value: res.value || "", url, title },
        };
      }

      case "highlight": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        const selector = getStringArg(a, "selector").trim();
        if (!ref && !selector) {
          return actionError(
            name,
            "invalid_args",
            "ref or selector is required"
          );
        }
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        const res = (await execInPage(
          buildPageCall(HIGHLIGHT_JS, { ref, selector }),
          15000,
          tab
        )) as ScriptResult | null;
        if (!res || !res.found) {
          const miss = missError(ref, selector, "");
          return actionError(name, miss.code, miss.message);
        }
        let url = wc.getURL() || "";
        let title = wc.getTitle() || "";
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { highlighted: res.name || res.tag || "", url, title },
        };
      }

      case "wait_for": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const text = getStringArg(a, "text").trim();
        const textGone = getStringArg(a, "textGone").trim();
        const selector = getStringArg(a, "selector").trim();
        const urlContains = getStringArg(a, "urlContains").trim();
        if (!text && !textGone && !selector && !urlContains) {
          return actionError(
            name,
            "invalid_args",
            "text, textGone, selector or urlContains is required"
          );
        }
        const requested = getNumberArg(a, "timeoutMs", 10000);
        const timeoutMs = Math.min(
          Math.max(requested > 0 ? requested : 10000, 250),
          30000
        );
        const started = Date.now();
        let matched = false;
        for (;;) {
          let probe: WaitProbe | null = null;
          if (text || textGone || selector) {
            try {
              probe = (await execInPage(
                buildPageCall(WAIT_PROBE_JS, {
                  text,
                  textGone,
                  selector,
                }),
                5000,
                tab
              )) as WaitProbe | null;
            } catch {
              probe = null;
            }
          }
          let currentUrl = "";
          try {
            currentUrl = wc.getURL() || "";
          } catch {
            currentUrl = "";
          }
          let allMatch = true;
          if (selector) allMatch = allMatch && !!probe && probe.selector === true;
          if (text) allMatch = allMatch && !!probe && probe.text === true;
          if (textGone) allMatch = allMatch && !!probe && probe.textGone === true;
          if (urlContains) {
            allMatch =
              allMatch &&
              currentUrl.toLowerCase().indexOf(urlContains.toLowerCase()) !== -1;
          }
          if (allMatch) {
            matched = true;
            break;
          }
          if (Date.now() - started >= timeoutMs) break;
          await sleep(250);
        }
        const elapsedMs = Date.now() - started;
        let url = "";
        let title = "";
        try {
          url = wc.getURL() || "";
          title = wc.getTitle() || "";
        } catch {
          url = "";
          title = "";
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { matched, elapsedMs, url, title },
        };
      }

      case "screenshot": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const wc = access.wc;
        const ref = getStringArg(a, "ref").trim();
        if (ref) {
          const err = refError(tab, ref);
          if (err) return actionError(name, err.code, err.message);
        }
        let clip: { x: number; y: number; width: number; height: number } | null =
          null;
        if (ref) {
          let probe: any = null;
          try {
            probe = await execInPage(
              buildPageCall(SCREENSHOT_RECT_JS, { ref }),
              5000,
              tab
            );
          } catch {
            probe = null;
          }
          const rect = probe && probe.found && probe.rect ? probe.rect : null;
          if (!rect) {
            return actionError(
              name,
              "element_not_found",
              `Ref ${ref} is no longer on the page — take a new snapshot`
            );
          }
          const viewport = probe && probe.viewport ? probe.viewport : null;
          const viewW =
            viewport && typeof viewport.w === "number" && viewport.w > 0
              ? viewport.w
              : Number.MAX_SAFE_INTEGER;
          const viewH =
            viewport && typeof viewport.h === "number" && viewport.h > 0
              ? viewport.h
              : Number.MAX_SAFE_INTEGER;
          const x1 = Math.max(
            0,
            Math.floor(Number(rect.x) || 0) - SCREENSHOT_MARGIN_PX
          );
          const y1 = Math.max(
            0,
            Math.floor(Number(rect.y) || 0) - SCREENSHOT_MARGIN_PX
          );
          const x2 = Math.min(
            viewW,
            Math.ceil((Number(rect.x) || 0) + (Number(rect.w) || 0)) +
              SCREENSHOT_MARGIN_PX
          );
          const y2 = Math.min(
            viewH,
            Math.ceil((Number(rect.y) || 0) + (Number(rect.h) || 0)) +
              SCREENSHOT_MARGIN_PX
          );
          if (x2 - x1 < 1 || y2 - y1 < 1) {
            return actionError(
              name,
              "invalid_args",
              "Element is outside the visible viewport"
            );
          }
          clip = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
        }
        let image: Electron.NativeImage;
        try {
          image = clip ? await wc.capturePage(clip) : await wc.capturePage();
        } catch (error: any) {
          return actionError(
            name,
            "internal",
            error?.message || "Screenshot capture failed"
          );
        }
        if (!image || image.isEmpty()) {
          return actionError(name, "internal", "Screenshot capture failed");
        }
        const png = image.toPNG();
        if (png.length > SCREENSHOT_MAX_BYTES) {
          return actionError(
            name,
            "screenshot_too_large",
            "Screenshot exceeds 8 MB"
          );
        }
        let savedPath = "";
        try {
          const dir = shotsDir();
          await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
          try {
            await fs.promises.chmod(dir, 0o700);
          } catch {
            /* best effort */
          }
          savedPath = path.join(dir, `shot-${Date.now()}.png`);
          await fs.promises.writeFile(savedPath, png, { mode: 0o600 });
          try {
            await fs.promises.chmod(savedPath, 0o600);
          } catch {
            /* best effort */
          }
        } catch (error: any) {
          return actionError(
            name,
            "internal",
            error?.message || "Failed to save screenshot"
          );
        }
        const size = image.getSize();
        return {
          ok: true,
          tool: name,
          url: access.url,
          title: access.title,
          data: {
            path: savedPath,
            bytes: png.length,
            width: size.width,
            height: size.height,
            tabId: tab.id,
            ...(ref ? { ref } : {}),
          },
        };
      }

      case "find": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const text = getStringArg(a, "text");
        const selector = getStringArg(a, "selector").trim();
        if (!text.trim() && !selector) {
          return actionError(
            name,
            "invalid_args",
            "text or selector is required"
          );
        }
        const rawLimit = getNumberArg(a, "limit", selector ? 10 : 20);
        const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 20);
        if (selector) {
          const startRef = nextRefNumber(tab);
          if (startRef > MAX_SNAPSHOT_REFS) {
            return actionError(
              name,
              "ref_cap",
              `Snapshot ref cap (${MAX_SNAPSHOT_REFS}) reached — take a new snapshot`
            );
          }
          const cappedLimit = Math.min(limit, MAX_SNAPSHOT_REFS - (startRef - 1));
          const res = (await execInPage(
            buildPageCall(FIND_SELECTOR_JS, {
              selector,
              limit: cappedLimit,
              startRef,
            }),
            15000,
            tab
          )) as { matches?: any[] } | null;
          if (!tab.snapshotId) {
            snapshotCounter += 1;
            tab.snapshotId = `s${snapshotCounter}`;
          }
          const matches: any[] = [];
          const rawMatches =
            res && Array.isArray(res.matches) ? res.matches : [];
          for (const entry of rawMatches) {
            if (!entry || typeof entry !== "object") continue;
            const ref = typeof entry.ref === "string" ? entry.ref : "";
            if (ref) tab.snapshotRefs.add(ref);
            matches.push({
              ref,
              tag: typeof entry.tag === "string" ? entry.tag : "",
              role: typeof entry.role === "string" ? entry.role : "",
              name: typeof entry.name === "string" ? entry.name : "",
              text: typeof entry.text === "string" ? entry.text : "",
              visible: entry.visible === true,
              box: entry.box,
            });
          }
          return {
            ok: true,
            tool: name,
            url: access.url,
            title: access.title,
            data: { matches, snapshotId: tab.snapshotId, tabId: tab.id },
          };
        }
        const res = (await execInPage(
          buildPageCall(FIND_TEXT_JS, { text: text.trim(), limit }),
          15000,
          tab
        )) as { matches?: any[] } | null;
        const matches: any[] = [];
        const rawMatches =
          res && Array.isArray(res.matches) ? res.matches : [];
        for (const entry of rawMatches) {
          if (!entry || typeof entry !== "object") continue;
          const item: Record<string, unknown> = {
            tag: typeof entry.tag === "string" ? entry.tag : "",
            text: typeof entry.text === "string" ? entry.text : "",
          };
          if (typeof entry.ref === "string" && entry.ref) item.ref = entry.ref;
          matches.push(item);
        }
        return {
          ok: true,
          tool: name,
          url: access.url,
          title: access.title,
          data: { matches, snapshotId: tab.snapshotId || "", tabId: tab.id },
        };
      }

      case "console": {
        const clear = getBoolArg(a, "clear", false);
        const rawLimit = getNumberArg(a, "limit", 50);
        const limit = Math.min(
          Math.max(Math.floor(rawLimit), 1),
          CONSOLE_BUFFER_LIMIT
        );
        // Pull any dialog the page recorded so dialogs show up here too.
        await drainPageDialogs(tab);
        // `clear: true` returns what was in the buffer, then empties it.
        const entries = tab.consoleEntries.slice(-limit);
        if (clear) tab.consoleEntries.length = 0;
        let url = "";
        let title = "";
        try {
          url = tab.view.webContents.getURL() || "";
          title = tab.view.webContents.getTitle() || "";
        } catch {
          url = "";
          title = "";
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { entries, tabId: tab.id },
        };
      }

      case "network": {
        const rawLimit = getNumberArg(a, "limit", 50);
        const limit = Math.min(
          Math.max(Math.floor(rawLimit), 1),
          NETWORK_BUFFER_LIMIT
        );
        const filter = getStringArg(a, "filter").trim().toLowerCase();
        let entries = tab.networkEntries;
        if (filter) {
          entries = entries.filter(
            (entry) => entry.url.toLowerCase().indexOf(filter) !== -1
          );
        }
        const newestFirst = entries.slice(-limit).reverse();
        let url = "";
        let title = "";
        try {
          url = tab.view.webContents.getURL() || "";
          title = tab.view.webContents.getTitle() || "";
        } catch {
          url = "";
          title = "";
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { entries: newestFirst, tabId: tab.id },
        };
      }

      case "upload_file": {
        const access = pageAccess(tab);
        if (!access.ok) {
          return actionError(name, access.error.code, access.error.message);
        }
        const ref = getStringArg(a, "ref").trim();
        const filePath = getStringArg(a, "path").trim();
        const snapErr = checkSnapshotArg(tab, a);
        if (snapErr) return actionError(name, snapErr.code, snapErr.message);
        if (!ref) {
          return actionError(name, "invalid_args", "ref is required");
        }
        if (!filePath) {
          return actionError(name, "invalid_args", "path is required");
        }
        const refErr = refError(tab, ref);
        if (refErr) return actionError(name, refErr.code, refErr.message);
        if (!path.isAbsolute(filePath)) {
          return actionError(
            name,
            "invalid_args",
            "path must be an absolute file path"
          );
        }
        let stats: fs.Stats | null = null;
        try {
          stats = await fs.promises.stat(filePath);
        } catch {
          stats = null;
        }
        if (!stats) {
          return actionError(name, "file_not_found", `No such file: ${filePath}`);
        }
        if (!stats.isFile()) {
          return actionError(
            name,
            "invalid_args",
            "path is not a regular file"
          );
        }
        if (stats.size > MAX_UPLOAD_BYTES) {
          return actionError(name, "file_too_large", "File exceeds 10 MB");
        }
        // Sensitive: its own dialog, never auto and never a stored rule.
        const approval = await requestUploadApproval(
          filePath,
          stats.size,
          access.url,
          host
        );
        if (!approval.allowed) {
          recordAudit(name, a, source, approval.decision, pageUrl, host);
          if (approval.decision === "approval_timeout") {
            return actionError(name, "approval_timeout", "Approval timed out");
          }
          return actionError(name, "user_denied", "Denied by user");
        }
        recordAudit(name, a, source, approval.decision, pageUrl, host);
        const upload = await setFileInputFiles(access.wc, ref, filePath);
        if (!upload.ok) {
          return actionError(name, upload.error.code, upload.error.message);
        }
        await sleep(150);
        let url = access.url;
        let title = access.title;
        try {
          url = access.wc.getURL() || url;
          title = access.wc.getTitle() || title;
        } catch {
          /* keep previous values */
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: {
            file: path.basename(filePath),
            path: filePath,
            bytes: stats.size,
            host,
            ref,
            url,
            title,
          },
        };
      }

      case "script": {
        const script = getStringArg(a, "script");
        if (!script.trim()) {
          return actionError(name, "invalid_args", "script is required");
        }
        const result = await confirmAndRunScript(script, tab.id);
        if (!result.success) {
          const message = result.error || "Script failed";
          recordAudit(name, a, source, "denied", pageUrl, host);
          if (message === "User cancelled") {
            return actionError(name, "user_cancelled", "User cancelled");
          }
          if (message === "No browser view") {
            return actionError(name, "no_page", "no browser view");
          }
          return actionError(name, "internal", message);
        }
        recordAudit(name, a, source, "allowed", pageUrl, host);
        let url = "";
        let title = "";
        try {
          url = tab.view.webContents.getURL() || "";
          title = tab.view.webContents.getTitle() || "";
        } catch {
          url = "";
          title = "";
        }
        return {
          ok: true,
          tool: name,
          url,
          title,
          data: { result: result.result, url, title },
        };
      }

      case "tabs": {
        const op = getStringArg(a, "op").trim().toLowerCase();
        if (!op || op === "list") {
          return { ok: true, tool: name, data: tabsPayload() };
        }
        if (op === "new") {
          const rawUrl = getStringArg(a, "url").trim();
          const newTab = createTab();
          let newUrl = "";
          let newTitle = "";
          if (rawUrl) {
            const nav = await navigateInternal(rawUrl, newTab);
            if (!nav.ok) {
              return actionError(
                name,
                nav.error?.code || "internal",
                nav.error?.message || "navigation failed"
              );
            }
            newUrl = nav.url;
            newTitle = nav.title;
          } else {
            try {
              newUrl = newTab.view.webContents.getURL() || "";
              newTitle = newTab.view.webContents.getTitle() || "";
            } catch {
              newUrl = "";
              newTitle = "";
            }
          }
          emitTabsUpdated();
          return {
            ok: true,
            tool: name,
            url: newUrl,
            title: newTitle,
            data: { ...tabsPayload(), tabId: newTab.id },
          };
        }
        if (op === "close" || op === "select") {
          const wantedId = getStringArg(a, "tabId").trim();
          if (!wantedId) {
            return actionError(name, "invalid_args", "tabId is required");
          }
          if (op === "select") {
            const picked = selectTab(wantedId);
            if (!picked) {
              return actionError(name, "unknown_tab", "Unknown tab id");
            }
            let selUrl = "";
            let selTitle = "";
            try {
              selUrl = picked.view.webContents.getURL() || "";
              selTitle = picked.view.webContents.getTitle() || "";
            } catch {
              selUrl = "";
              selTitle = "";
            }
            return {
              ok: true,
              tool: name,
              url: selUrl,
              title: selTitle,
              data: tabsPayload(),
            };
          }
          if (!getTab(wantedId)) {
            return actionError(name, "unknown_tab", "Unknown tab id");
          }
          closeTab(wantedId);
          return { ok: true, tool: name, data: tabsPayload() };
        }
        return actionError(
          name,
          "invalid_args",
          "op must be one of list, new, close, select"
        );
      }

      default:
        return actionError(name, "unknown_tool", `Unknown tool: ${name}`);
    }
  } catch (error: any) {
    return actionError(name, "internal", error?.message || String(error));
  }
  return actionError(name, "internal", "Unhandled tool state");
}

/**
 * Slice 5: page dialogs (alert/confirm/prompt) recorded during an action are
 * drained into the tab's console buffer + pending list and handed to the
 * caller in the result's `dialogs` field, then cleared.
 */
async function runPageAction(
  tool: string,
  args?: Record<string, unknown>,
  opts?: RunPageActionOptions
): Promise<PageAction> {
  const result = await runPageActionCore(tool, args, opts);
  try {
    const a: Record<string, unknown> =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const resolved = resolveTargetTab(a);
    if (resolved.ok) {
      await drainPageDialogs(resolved.tab);
      const pending = takePendingDialogs(resolved.tab);
      if (pending.length > 0) result.dialogs = pending;
    }
  } catch {
    /* dialog collection is best-effort */
  }
  return result;
}

ipcMain.handle(
  "page-snapshot",
  async (event, args?: { maxText?: number; tabId?: string }) => {
    try {
      return await takePageSnapshot(args);
    } catch (error: any) {
      const result: SnapshotResult = {
        ok: false,
        error: { code: "internal", message: error?.message || String(error) },
      };
      return result;
    }
  }
);

ipcMain.handle("page-audit-tail", async () => readAuditTail());

// Slice 5: persistent per-site rules (Settings → Allowed actions).
ipcMain.handle("permission-rules-list", async () => ({
  rules: listPermissionRules(),
}));

ipcMain.handle("permission-rules-revoke", async (event, rule: string) => ({
  ok: revokePermissionRule(typeof rule === "string" ? rule.trim() : ""),
}));

ipcMain.handle(
  "page-action",
  async (
    event,
    tool: string,
    args?: Record<string, unknown>,
    opts?: PageActionOptions
  ) => {
    // `opts.auto === true` (Auto-Approve toggle in the UI) skips the dialog for
    // STATE_CHANGING tools only; SENSITIVE tools always confirm in main.
    const auto =
      !!opts && typeof opts === "object" && (opts as PageActionOptions).auto === true;
    return runPageAction(tool, args, { auto, source: "renderer" });
  }
);

// File operations (with user approval)
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;

ipcMain.handle("read-file", async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ["openFile"],
      filters: [
        { name: "Text Files", extensions: ["txt", "md", "json", "csv"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: "User cancelled" };
    }

    const filePath = result.filePaths[0];
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) {
      return { success: false, error: "Not a regular file" };
    }
    if (stats.size > MAX_READ_FILE_BYTES) {
      return { success: false, error: "File too large (max 2 MB)" };
    }
    const content = await fs.promises.readFile(filePath, "utf-8");

    console.log("[Security] File read:", filePath);
    return { success: true, content, path: filePath };
  } catch (error: any) {
    console.error("Error reading file:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle(
  "write-file",
  async (event, content: string, suggestedName?: string) => {
    try {
      const result = await dialog.showSaveDialog(mainWindow!, {
        defaultPath: suggestedName || "document.txt",
        filters: [
          { name: "Text Files", extensions: ["txt"] },
          { name: "Markdown", extensions: ["md"] },
          { name: "JSON", extensions: ["json"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });

      if (result.canceled || !result.filePath) {
        return { success: false, error: "User cancelled" };
      }

      fs.writeFileSync(result.filePath, content, "utf-8");

      console.log("[Security] File written:", result.filePath);
      return { success: true, path: result.filePath };
    } catch (error: any) {
      console.error("Error writing file:", error);
      return { success: false, error: error.message };
    }
  }
);

// Shell command execution (confirmed, argv spawn — never a shell)
const COMMAND_TIMEOUT_MS = 30_000;
const COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Split a command string into argv tokens, honoring single/double quotes.
 * No shell is involved: the first token is the binary, the rest are literals.
 */
function parseCommandLine(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      // Inside double quotes, \" and \\ are escapes; inside single quotes
      // everything is literal (POSIX).
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === "\\") {
          current += next;
          i++;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

type CommandResult = {
  success: boolean;
  stdout?: string;
  stderr?: string;
  code?: number | null;
  error?: string;
};

function runCommandArgv(argv: string[]): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ReturnType<typeof spawn> | null = null;
    try {
      child = spawn(argv[0], argv.slice(1), {
        timeout: COMMAND_TIMEOUT_MS,
        shell: false,
        windowsHide: true,
      });
    } catch (error: any) {
      finish({ success: false, error: error?.message || String(error) });
      return;
    }
    if (!child) {
      finish({ success: false, error: "Failed to start command" });
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < COMMAND_MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < COMMAND_MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });
    child.on("error", (error: Error) => {
      finish({ success: false, error: error.message, stdout, stderr });
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        finish({ success: true, stdout, stderr, code });
        return;
      }
      const reason =
        code === null
          ? `Command terminated${signal ? ` (${signal})` : ""}`
          : `Command exited with code ${code}`;
      finish({ success: false, error: reason, stdout, stderr, code });
    });
  });
}

ipcMain.handle("execute-command", async (event, command: string) => {
  try {
    // Security: Show confirmation dialog with command
    const result = await dialog.showMessageBox(mainWindow!, {
      type: "warning",
      title: "Execute Command",
      message: "The AI wants to execute the following command:",
      detail: command,
      buttons: ["Cancel", "Execute"],
      defaultId: 0,
      cancelId: 0,
    });

    if (result.response !== 1) {
      return { success: false, error: "User cancelled" };
    }

    const raw = typeof command === "string" ? command.trim() : "";
    const argv = parseCommandLine(raw);
    if (argv.length === 0 || !argv[0]) {
      return { success: false, error: "Empty command" };
    }

    // Execute without a shell so metacharacters are inert.
    const outcome = await runCommandArgv(argv);
    console.log("[Security] Command executed (argv):", argv.length);
    return outcome;
  } catch (error: any) {
    console.error("Error executing command:", error);
    return { success: false, error: error.message };
  }
});

// Agent mode confirmation
ipcMain.handle(
  "confirm-agent-action",
  async (event, action: string, details: string) => {
    const result = await dialog.showMessageBox(mainWindow!, {
      type: "question",
      title: "Agent Mode - Confirm Action",
      message: `AI Agent wants to: ${action}`,
      detail: details,
      buttons: ["Deny", "Approve"],
      defaultId: 0,
      cancelId: 0,
    });

    return result.response === 1;
  }
);

// Ad blocker toggle
ipcMain.handle("set-ad-blocker", async (event, enabled: boolean) => {
  adBlockerEnabled = enabled;
  console.log("[Ad Blocker]", enabled ? "Enabled" : "Disabled");
  return { success: true };
});

ipcMain.handle("get-ad-blocker-status", async () => {
  return adBlockerEnabled;
});

/**
 * Hermes provider (Hermes gateway API server)
 * The API key lives only in the main process, inside the app's user-data directory.
 * The renderer never sees it and never talks to the gateway directly.
 */

const HERMES_TIMEOUT_MS = 180_000;
const HERMES_TEST_TIMEOUT_MS = 15_000;
const HERMES_PROFILE_RE = /^[A-Za-z0-9._-]+$/;

let hermesAbortController: AbortController | null = null;
let hermesAbortedByUser = false;
// Request id of the single in-flight Hermes request (used by hermes-abort + hermes-chunk)
let hermesActiveRequestId: string | null = null;

function hermesKeyFile(): string {
  return path.join(app.getPath("userData"), "hermes-key.json");
}

function readHermesKey(): string | null {
  try {
    const raw = fs.readFileSync(hermesKeyFile(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.data !== "string") return null;
    const buf = Buffer.from(parsed.data, "base64");
    if (parsed.encrypted) {
      if (!safeStorage.isEncryptionAvailable()) return null;
      return safeStorage.decryptString(buf);
    }
    return buf.toString("utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error("[Hermes] Failed to read key file:", error?.message || error);
    }
    return null;
  }
}

function writeHermesKeyFile(payload: { encrypted: boolean; data: string }) {
  const file = hermesKeyFile();
  fs.writeFileSync(file, JSON.stringify(payload), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(file, 0o600);
}

function hermesEndpoints(
  baseUrl: string,
  profile: string
): { url: string; modelsUrl: string; origin: string } {
  const rawBase = String(baseUrl || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new Error("Invalid Hermes base URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Hermes base URL must start with http:// or https://");
  }
  const profileName = String(profile || "").trim();
  if (profileName && !HERMES_PROFILE_RE.test(profileName)) {
    throw new Error("Hermes profile must match [A-Za-z0-9._-]+");
  }
  const root = rawBase.replace(/\/+$/, "");
  if (profileName) {
    const prefix = `${parsed.origin}/p/${encodeURIComponent(profileName)}/v1`;
    return {
      url: `${prefix}/chat/completions`,
      modelsUrl: `${prefix}/models`,
      origin: parsed.origin,
    };
  }
  return {
    url: `${root}/chat/completions`,
    modelsUrl: `${parsed.origin}/v1/models`,
    origin: parsed.origin,
  };
}

/**
 * Slice 7: one place that turns an HTTP status + gateway body into a plain
 * language failure. `status === 0` means the request never reached the gateway
 * (network error / timeout). Existing codes (admission_conflict, cancelled,
 * iteration_budget_exhausted, timeout) stay intact — the code is always part
 * of the message so callers can map it.
 */
type HermesFailure = { code: string; friendly: string; hint: string; message: string };

function describeHermesFailure(
  status: number,
  bodyText: string,
  codeHint?: string
): HermesFailure {
  const body = typeof bodyText === "string" ? bodyText : "";
  let detail = body.slice(0, 300).trim();
  let parsed: any = null;
  try {
    parsed = body ? JSON.parse(body) : null;
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === "object") {
    const candidate =
      parsed?.error?.message || parsed?.hermes?.error || parsed?.hermes?.error_code;
    if (typeof candidate === "string" && candidate) detail = candidate.slice(0, 300);
  }
  const serverCode = String(
    codeHint || parsed?.error?.code || parsed?.hermes?.error_code || ""
  ).trim();

  let code = "unknown";
  let friendly = "The gateway answered with an unexpected error";
  let hint = "Check the gateway logs on the host, then try again.";

  if (status === 401 || status === 403) {
    code = "auth";
    friendly = "The API key was rejected — check API_SERVER_KEY on the gateway";
    hint = "Paste the key from the gateway's API_SERVER_KEY into Settings → Hermes.";
  } else if (status === 404) {
    code = "not_found";
    friendly = "This URL doesn't look like a Hermes API — it usually ends with /v1";
    hint = "Example base URL: http://127.0.0.1:8642/v1";
  } else if (status === 408 || status === 504) {
    code = "timeout";
    friendly = "The gateway didn't answer in time";
    hint = "Check the gateway is running and on the same Tailscale network.";
  } else if (status === 409 || serverCode === "admission_conflict") {
    code = "admission_conflict";
    friendly = "Hermes refused the request — another turn is already running on the gateway";
    hint = "Wait for the running turn to finish, then retry.";
  } else if (status === 429) {
    code = "rate_limited";
    friendly = "The gateway is rate limiting requests";
    hint = "Wait a few seconds and try again.";
  } else if (status === 0) {
    code = "unreachable";
    friendly = "Can't reach the gateway";
    hint = "Is it running and on the same Tailscale network?";
  } else if (status >= 500) {
    code = "server_error";
    friendly = "The gateway hit an internal error";
    hint = "Check the gateway logs on the host, then try again.";
  } else if (status >= 400) {
    code = "bad_request";
    friendly = "The gateway rejected the request";
    hint = "Check the model name and base URL in Settings → Hermes.";
  }
  if (serverCode && code === "unknown") code = serverCode;

  const suffix = `${code}${status ? `, HTTP ${status}` : ""}`;
  const message = `${friendly} (${suffix})${detail ? `: ${detail}` : ""}`;
  return { code, friendly, hint, message };
}

/** Error carrying the extra fields; the message already holds code + friendly text. */
function hermesFailureError(failure: HermesFailure): Error {
  const error = new Error(failure.message);
  error.name = "HermesError";
  const tagged = error as Error & {
    errorCode?: string;
    friendly?: string;
    hint?: string;
  };
  tagged.errorCode = failure.code;
  tagged.friendly = failure.friendly;
  tagged.hint = failure.hint;
  return error;
}

ipcMain.handle("hermes-set-key", async (event, key: string) => {
  const value = typeof key === "string" ? key.trim() : "";
  const encrypted = safeStorage.isEncryptionAvailable();
  if (!value) {
    try {
      fs.unlinkSync(hermesKeyFile());
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    return { ok: true, encrypted };
  }
  const buf = encrypted
    ? safeStorage.encryptString(value)
    : Buffer.from(value, "utf8");
  writeHermesKeyFile({ encrypted, data: buf.toString("base64") });
  return { ok: true, encrypted };
});

ipcMain.handle("hermes-key-status", async () => {
  const key = readHermesKey();
  return { configured: !!key && key.length > 0 };
});

ipcMain.handle("hermes-abort", async (event, requestId?: string) => {
  const wanted = typeof requestId === "string" ? requestId.trim() : "";
  if (hermesAbortController) {
    // Single in-flight request: abort unless the caller names a different request.
    if (!wanted || !hermesActiveRequestId || hermesActiveRequestId === wanted) {
      hermesAbortedByUser = true;
      hermesAbortController.abort(new Error("Request aborted by user"));
    }
  }
  return { ok: true };
});

ipcMain.handle("hermes-test", async (event, args: any) => {
  try {
    const { baseUrl, profile, model } = args || {};
    const { modelsUrl } = hermesEndpoints(baseUrl, profile || "");
    const key = readHermesKey();
    if (!key) return { ok: false, detail: "No Hermes API key saved" };

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Timed out")),
      HERMES_TEST_TIMEOUT_MS
    );
    let response: Response;
    try {
      response = await fetch(modelsUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const body = await response.text();
    if (!response.ok) {
      let detail = body.slice(0, 300) || response.statusText;
      try {
        const parsed = JSON.parse(body);
        detail = parsed?.error?.message || detail;
      } catch {}
      return { ok: false, detail: `HTTP ${response.status}: ${detail}` };
    }

    let data: any = null;
    try {
      data = JSON.parse(body);
    } catch {}
    const ids: string[] = Array.isArray(data?.data)
      ? data.data.map((m: any) => m?.id).filter(Boolean)
      : [];
    const wanted = String(model || "").trim();
    const missing = wanted && !ids.includes(wanted);
    return {
      ok: true,
      detail: `Connected. Models: ${
        ids.length ? ids.join(", ") : "(none)"
      }${missing ? ` — requested model "${wanted}" is not listed` : ""}`,
    };
  } catch (error: any) {
    return { ok: false, detail: error?.message || String(error) };
  }
});

ipcMain.handle("hermes-chat", async (event, args: any) => {
  const { baseUrl, profile, model, messages, temperature, maxTokens } =
    args || {};
  const key = readHermesKey();
  if (!key) {
    throw new Error(
      "Hermes API key not configured. Open Settings, paste the key and leave the field."
    );
  }
  const { url } = hermesEndpoints(baseUrl, profile || "");

  const controller = new AbortController();
  hermesAbortController = controller;
  hermesAbortedByUser = false;
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`Hermes request timed out after ${HERMES_TIMEOUT_MS / 1000}s`)
      ),
    HERMES_TIMEOUT_MS
  );

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model || "hermes-agent",
        messages,
        temperature,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });
  } catch (error: any) {
    clearTimeout(timer);
    if (hermesAbortController === controller) hermesAbortController = null;
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      const abortError = new Error(
        hermesAbortedByUser
          ? "Request aborted by user"
          : reason instanceof Error
          ? reason.message
          : "Request aborted"
      );
      abortError.name = "AbortError";
      throw abortError;
    }
    throw hermesFailureError(
      describeHermesFailure(0, error?.message || String(error))
    );
  }

  try {
    const body = await response.text();
    let data: any = null;
    try {
      data = body ? JSON.parse(body) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const code = data?.error?.code || data?.hermes?.error_code || "";
      throw hermesFailureError(
        describeHermesFailure(response.status, body, code || undefined)
      );
    }

    if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
      throw new Error(
        `Hermes returned no choices${
          data?.hermes?.error_code ? ` (${data.hermes.error_code})` : ""
        }`
      );
    }

    const choice = data.choices[0];
    const content =
      typeof choice?.message?.content === "string" ? choice.message.content : "";
    const finishReason = choice?.finish_reason || "stop";
    const errorCode = data?.hermes?.error_code || "";

    if (finishReason === "cancelled" || finishReason === "error") {
      throw new Error(
        data?.hermes?.error ||
          `Hermes turn ended with finish_reason "${finishReason}"${
            errorCode ? ` (${errorCode})` : ""
          }`
      );
    }

    return {
      content,
      finishReason,
      errorCode,
      iterationBudgetExhausted:
        finishReason === "length" && errorCode === "iteration_budget_exhausted",
    };
  } finally {
    clearTimeout(timer);
    if (hermesAbortController === controller) hermesAbortController = null;
  }
});

/**
 * Streaming Hermes chat (slice 4): same contract as `hermes-chat` but requests
 * `"stream": true`, parses the SSE stream, forwards each text delta to the
 * renderer as `hermes-chunk { requestId, delta }`, and resolves with the same
 * `{ content, finishReason, errorCode, iterationBudgetExhausted }` shape.
 */
ipcMain.handle("hermes-chat-stream", async (event, args: any) => {
  const {
    baseUrl,
    profile,
    model,
    messages,
    temperature,
    maxTokens,
    requestId,
  } = args || {};
  const chunkRequestId =
    typeof requestId === "string" && requestId.trim()
      ? requestId.trim()
      : `hermes-${Date.now()}`;
  const key = readHermesKey();
  if (!key) {
    throw new Error(
      "Hermes API key not configured. Open Settings, paste the key and leave the field."
    );
  }
  const { url } = hermesEndpoints(baseUrl, profile || "");

  const controller = new AbortController();
  hermesAbortController = controller;
  hermesAbortedByUser = false;
  hermesActiveRequestId = chunkRequestId;
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`Hermes request timed out after ${HERMES_TIMEOUT_MS / 1000}s`)
      ),
    HERMES_TIMEOUT_MS
  );

  const buildAbortError = (): Error => {
    const reason: unknown = controller.signal.reason;
    const abortError = new Error(
      hermesAbortedByUser
        ? "Request aborted by user"
        : reason instanceof Error
        ? reason.message
        : "Request aborted"
    );
    abortError.name = "AbortError";
    return abortError;
  };

  const sendChunk = (delta: string): void => {
    if (!delta) return;
    if (event.sender.isDestroyed()) return;
    event.sender.send("hermes-chunk", { requestId: chunkRequestId, delta });
  };

  // Slice 7: live timeline + status + approval + reasoning events. Every
  // payload carries the requestId so the renderer can ignore stale streams.
  const sendHermesEvent = (channel: string, payload: unknown): void => {
    if (event.sender.isDestroyed()) return;
    const body =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {};
    event.sender.send(channel, { requestId: chunkRequestId, ...body });
  };

  const sendReasoning = (delta: string): void => {
    if (!delta) return;
    if (event.sender.isDestroyed()) return;
    event.sender.send("hermes-reasoning", { requestId: chunkRequestId, delta });
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model || "hermes-agent",
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
      }),
      signal: controller.signal,
    });
  } catch (error: any) {
    clearTimeout(timer);
    if (hermesAbortController === controller) hermesAbortController = null;
    if (hermesActiveRequestId === chunkRequestId) hermesActiveRequestId = null;
    if (controller.signal.aborted) {
      throw buildAbortError();
    }
    throw hermesFailureError(
      describeHermesFailure(0, error?.message || String(error))
    );
  }

  try {
    if (!response.ok) {
      const body = await response.text();
      let data: any = null;
      try {
        data = body ? JSON.parse(body) : null;
      } catch {
        data = null;
      }
      const code = data?.error?.code || data?.hermes?.error_code || "";
      throw hermesFailureError(
        describeHermesFailure(response.status, body, code || undefined)
      );
    }

    const contentType = String(
      response.headers.get("content-type") || ""
    ).toLowerCase();

    // Fallback: gateway ignored `stream: true` and answered with plain JSON.
    if (!contentType.includes("text/event-stream")) {
      const body = await response.text();
      let data: any = null;
      try {
        data = body ? JSON.parse(body) : null;
      } catch {
        data = null;
      }
      if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
        throw new Error(
          `Hermes returned no choices${
            data?.hermes?.error_code ? ` (${data.hermes.error_code})` : ""
          }`
        );
      }
      const choice = data.choices[0];
      const content =
        typeof choice?.message?.content === "string"
          ? choice.message.content
          : "";
      const finishReason = choice?.finish_reason || "stop";
      const errorCode = data?.hermes?.error_code || "";
      if (finishReason === "cancelled" || finishReason === "error") {
        throw new Error(
          data?.hermes?.error ||
            `Hermes turn ended with finish_reason "${finishReason}"${
              errorCode ? ` (${errorCode})` : ""
            }`
        );
      }
      sendChunk(content);
      return {
        content,
        finishReason,
        errorCode,
        iterationBudgetExhausted:
          finishReason === "length" && errorCode === "iteration_budget_exhausted",
      };
    }

    const stream = response.body;
    if (!stream) {
      throw new Error("Hermes returned an empty stream");
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let finishReason = "";
    let errorCode = "";
    let hermesError = "";
    let sawDone = false;

    // Slice 7: full SSE frames — an `event:` line applies to the `data:` line
    // that follows it and is reset by the blank line between frames.
    let currentEvent = "";
    const handleCustomEvent = (eventName: string, payload: string): void => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(payload);
      } catch {
        parsed = null;
      }
      const body =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : { raw: payload };
      if (eventName === "hermes.tool.progress") {
        sendHermesEvent("hermes-tool-event", body);
      } else if (eventName === "hermes.status") {
        sendHermesEvent("hermes-status", body);
      } else if (eventName === "approval.request") {
        sendHermesEvent("hermes-approval", body);
      }
    };

    const handleLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, "");
      if (!line.trim()) {
        currentEvent = "";
        return;
      }
      if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
        return;
      }
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      const eventName = currentEvent;
      currentEvent = "";
      if (!payload || sawDone) return;
      if (
        eventName === "hermes.tool.progress" ||
        eventName === "hermes.status" ||
        eventName === "approval.request"
      ) {
        handleCustomEvent(eventName, payload);
        return;
      }
      if (payload === "[DONE]") {
        sawDone = true;
        return;
      }
      let data: any = null;
      try {
        data = JSON.parse(payload);
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      if (data.hermes && typeof data.hermes === "object") {
        if (typeof data.hermes.error_code === "string" && data.hermes.error_code) {
          errorCode = data.hermes.error_code;
        }
        if (typeof data.hermes.error === "string" && data.hermes.error) {
          hermesError = data.hermes.error;
        }
      }
      const choice =
        Array.isArray(data.choices) && data.choices.length > 0
          ? data.choices[0]
          : null;
      if (!choice) return;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = choice?.delta?.content;
      if (typeof delta === "string" && delta.length > 0) {
        content += delta;
        sendChunk(delta);
      }
      // Slice 7: thinking text arrives as `reasoning_content`, never mixed
      // into the answer content.
      const reasoning = choice?.delta?.reasoning_content;
      if (typeof reasoning === "string" && reasoning.length > 0) {
        sendReasoning(reasoning);
      }
    };

    try {
      while (!sawDone) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (!sawDone && buffer.trim()) {
        for (const line of buffer.split("\n")) handleLine(line);
      }
    } catch (error: any) {
      if (controller.signal.aborted) {
        throw buildAbortError();
      }
      throw new Error(
        `Hermes stream failed: ${error?.message || error}`
      );
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }

    if (finishReason === "cancelled" || finishReason === "error") {
      throw new Error(
        hermesError ||
          `Hermes turn ended with finish_reason "${finishReason}"${
            errorCode ? ` (${errorCode})` : ""
          }`
      );
    }

    return {
      content,
      finishReason: finishReason || "stop",
      errorCode,
      iterationBudgetExhausted:
        finishReason === "length" && errorCode === "iteration_budget_exhausted",
    };
  } finally {
    clearTimeout(timer);
    if (hermesAbortController === controller) hermesAbortController = null;
    if (hermesActiveRequestId === chunkRequestId) hermesActiveRequestId = null;
  }
});

/**
 * Conversation persistence (slice 4)
 * One JSON file per conversation under `userData/conversations` (dir 0700,
 * files 0600). Ids are validated against a strict regex so no path traversal
 * is possible; anything invalid yields null/false.
 */

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONVERSATION_MAX_MESSAGES = 200;
const CONVERSATION_TITLE_MAX = 80;

type ConversationMessage = { role: string; content: string };

type ConversationSummary = {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
};

type ConversationRecord = {
  id: string;
  title: string;
  updatedAt: number;
  messages: ConversationMessage[];
};

function conversationsDir(): string {
  return path.join(app.getPath("userData"), "conversations");
}

function isValidConversationId(id: unknown): id is string {
  return typeof id === "string" && CONVERSATION_ID_RE.test(id);
}

function conversationFile(id: string): string {
  return path.join(conversationsDir(), `${id}.json`);
}

async function ensureConversationsDir(): Promise<string> {
  const dir = conversationsDir();
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.promises.chmod(dir, 0o700);
  } catch {}
  return dir;
}

function normalizeConversationTitle(title: unknown): string {
  const raw = typeof title === "string" ? title : "";
  const trimmed = raw.replace(/\s+/g, " ").trim();
  return (trimmed || "Untitled").slice(0, CONVERSATION_TITLE_MAX);
}

function normalizeConversationMessages(messages: unknown): ConversationMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: ConversationMessage[] = [];
  for (const entry of messages) {
    if (!entry || typeof entry !== "object") continue;
    const role = (entry as { role?: unknown }).role;
    const content = (entry as { content?: unknown }).content;
    if (typeof role !== "string" || typeof content !== "string") continue;
    out.push({ role: role.slice(0, 32), content });
  }
  return out.slice(-CONVERSATION_MAX_MESSAGES);
}

async function readConversation(id: unknown): Promise<ConversationRecord | null> {
  if (!isValidConversationId(id)) return null;
  try {
    const raw = await fs.promises.readFile(conversationFile(id), "utf8");
    const parsed: any = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const updatedAt =
      typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : 0;
    return {
      id,
      title: normalizeConversationTitle(parsed.title),
      updatedAt,
      messages: normalizeConversationMessages(parsed.messages),
    };
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error(
        "[Conversations] Failed to read conversation:",
        id,
        error?.message || error
      );
    }
    return null;
  }
}

async function conversationIdExists(id: string): Promise<boolean> {
  try {
    await fs.promises.access(conversationFile(id));
    return true;
  } catch {
    return false;
  }
}

ipcMain.handle("conversations-list", async () => {
  const dir = await ensureConversationsDir();
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch (error: any) {
    console.error(
      "[Conversations] Failed to list conversations:",
      error?.message || error
    );
    return { conversations: [] };
  }
  const conversations: ConversationSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isValidConversationId(id)) continue;
    const record = await readConversation(id);
    if (!record) continue;
    conversations.push({
      id: record.id,
      title: record.title,
      updatedAt: record.updatedAt,
      messageCount: record.messages.length,
    });
  }
  conversations.sort(
    (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
  );
  return { conversations };
});

ipcMain.handle("conversations-get", async (event, id: string) => {
  const record = await readConversation(id);
  if (!record) return null;
  return {
    id: record.id,
    title: record.title,
    updatedAt: record.updatedAt,
    messages: record.messages,
  };
});

ipcMain.handle("conversations-save", async (event, args: any) => {
  const { id: rawId, title, messages } = args || {};
  const titleNorm = normalizeConversationTitle(title);
  const messagesNorm = normalizeConversationMessages(messages);
  let id: string;
  if (rawId !== undefined && rawId !== null && rawId !== "") {
    if (!isValidConversationId(rawId)) {
      throw new Error("Invalid conversation id");
    }
    id = rawId;
  } else {
    const stamp = Date.now();
    id = `c${stamp}`;
    let suffix = 1;
    while (await conversationIdExists(id)) {
      id = `c${stamp}-${suffix++}`;
    }
  }
  const updatedAt = Date.now();
  const record: ConversationRecord = {
    id,
    title: titleNorm,
    updatedAt,
    messages: messagesNorm,
  };
  await ensureConversationsDir();
  const file = conversationFile(id);
  await fs.promises.writeFile(file, JSON.stringify(record, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fs.promises.chmod(file, 0o600);
  } catch {}
  return { id, title: titleNorm, updatedAt };
});

ipcMain.handle("conversations-delete", async (event, id: string) => {
  if (!isValidConversationId(id)) return { ok: false };
  try {
    await fs.promises.unlink(conversationFile(id));
    return { ok: true };
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error(
        "[Conversations] Failed to delete conversation:",
        id,
        error?.message || error
      );
    }
    return { ok: false };
  }
});

/**
 * Phase 2 remote control
 * Authenticated HTTP listener on this laptop's Tailscale address so Hermes on the
 * gateway host can act on the open tab: navigate, read page text, run script.
 * The script call always shows the same confirmation dialog as the UI path.
 */

const REMOTE_CONTROL_HOST =
  process.env.AI_BROWSER_REMOTE_HOST || "127.0.0.1";
const REMOTE_CONTROL_PORT = Number(process.env.AI_BROWSER_REMOTE_PORT || 8643);
const REMOTE_BODY_LIMIT = 256 * 1024;
// Auto-Approve toggle in the UI (default off). When the user turns it on,
// remote Hermes agent STATE_CHANGING actions (navigate/click/type/...) skip the
// native dialog too, exactly like the local agent loop. SENSITIVE tools
// (`script`, `upload_file`) always confirm on this laptop no matter what.
let uiAutoApprove = false;
function remoteActionOptions(): RunPageActionOptions {
  return { auto: uiAutoApprove, source: "remote" };
}

// Slice 5: runtime remote-control config, persisted at
// userData/remote-config.json (0600). `enabled` controls the listener and
// `readonly` gates every tool whose tier is not read_only. The
// AI_BROWSER_REMOTE_READONLY env var forces read-only on top of the file.
type RemoteConfig = { enabled: boolean; readonly: boolean };
const remoteConfig: RemoteConfig = { enabled: true, readonly: false };
let remoteServer: http.Server | null = null;

const REMOTE_RATE_LIMIT = 120;
const REMOTE_RATE_WINDOW_MS = 60_000;
let remoteRateHits: number[] = [];

const REMOTE_READONLY_ERROR: ActionError = {
  code: "read_only_mode",
  message: "Remote control is read-only",
};

function remoteConfigFile(): string {
  return path.join(app.getPath("userData"), "remote-config.json");
}

function envRemoteReadonly(): boolean {
  const raw = String(process.env.AI_BROWSER_REMOTE_READONLY || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function remoteIsReadonly(): boolean {
  return remoteConfig.readonly || envRemoteReadonly();
}

function loadRemoteConfig(): void {
  try {
    const parsed: any = JSON.parse(fs.readFileSync(remoteConfigFile(), "utf8"));
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.enabled === "boolean") {
        remoteConfig.enabled = parsed.enabled;
      }
      if (typeof parsed.readonly === "boolean") {
        remoteConfig.readonly = parsed.readonly;
      }
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error(
        "[Remote] Failed to load remote config:",
        error?.message || error
      );
    }
  }
}

function saveRemoteConfig(): void {
  const file = remoteConfigFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        { enabled: remoteConfig.enabled, readonly: remoteConfig.readonly },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o600 }
    );
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  } catch (error: any) {
    console.error(
      "[Remote] Failed to save remote config:",
      error?.message || error
    );
  }
}

function remoteControlStatus(): {
  enabled: boolean;
  readonly: boolean;
  host: string;
  port: number;
} {
  return {
    enabled: remoteConfig.enabled,
    readonly: remoteIsReadonly(),
    host: REMOTE_CONTROL_HOST,
    port: REMOTE_CONTROL_PORT,
  };
}

/** Sliding-window rate limit: true when this request must get a 429. */
function remoteRateLimited(now: number = Date.now()): boolean {
  const cutoff = now - REMOTE_RATE_WINDOW_MS;
  while (remoteRateHits.length > 0 && remoteRateHits[0] <= cutoff) {
    remoteRateHits.shift();
  }
  if (remoteRateHits.length >= REMOTE_RATE_LIMIT) return true;
  remoteRateHits.push(now);
  return false;
}

function remoteTokenFile(): string {
  return path.join(app.getPath("userData"), "remote-token.json");
}

let remoteTokenCache: string | null = null;

function getRemoteToken(): string {
  if (remoteTokenCache) return remoteTokenCache;
  const file = remoteTokenFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed.token === "string" && parsed.token.length >= 32) {
      remoteTokenCache = parsed.token;
      return parsed.token;
    }
  } catch {}
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, JSON.stringify({ token }), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
  remoteTokenCache = token;
  return token;
}

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > REMOTE_BODY_LIMIT) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function stopRemoteControl(): void {
  const server = remoteServer;
  remoteServer = null;
  if (!server) return;
  try {
    try {
      const closable = server as http.Server & {
        closeAllConnections?: () => void;
      };
      if (typeof closable.closeAllConnections === "function") {
        closable.closeAllConnections();
      }
    } catch {
      /* keep-alive sockets are best effort */
    }
    server.close(() => {
      console.log("[Remote] listener stopped");
    });
  } catch (error: any) {
    console.error("[Remote] stop failed:", error?.message || error);
  }
}

function startRemoteControl(): void {
  if (remoteServer) return;
  if (!remoteConfig.enabled) {
    console.log("[Remote] disabled by config — listener not started");
    return;
  }
  const server = http.createServer(async (req, res) => {
    const finish = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const pathname = (req.url || "").split("?")[0];

    // Slice 5: every /v1/* request passes the runtime gate first.
    if (pathname.startsWith("/v1/")) {
      if (!remoteConfig.enabled) {
        return finish(403, { error: "disabled" });
      }
      if (remoteRateLimited()) {
        return finish(429, { error: "rate_limited" });
      }
    }

    const auth = String(req.headers.authorization || "");
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!tokenMatches(provided, getRemoteToken())) {
      return finish(401, { error: "unauthorized" });
    }

    try {
      if (req.method === "GET" && pathname === "/v1/page") {
        const result = await runPageAction("read_page", {}, remoteActionOptions());
        if (result.ok) return finish(200, result.data);
        if (result.error.code === "no_page") {
          return finish(503, { error: "no page loaded" });
        }
        return finish(500, { error: result.error.message });
      }

      if (req.method === "POST" && pathname === "/v1/navigate") {
        if (remoteIsReadonly()) {
          return finish(200, { ok: false, error: REMOTE_READONLY_ERROR });
        }
        const raw = await readRequestBody(req);
        let parsed: any = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          return finish(400, { error: "invalid JSON" });
        }
        if (!parsed || typeof parsed.url !== "string" || !parsed.url.trim()) {
          return finish(400, { error: "url is required" });
        }
        const result = await runPageAction(
          "navigate",
          { url: parsed.url },
          remoteActionOptions()
        );
        if (result.ok) {
          const dataUrl =
            result.data && typeof result.data.url === "string"
              ? result.data.url
              : "";
          const finalUrl = dataUrl || result.url || "";
          return finish(200, { ok: true, url: finalUrl });
        }
        if (result.error.code === "no_page") {
          return finish(503, { error: "no browser view" });
        }
        if (result.error.code === "invalid_args") {
          return finish(400, { error: result.error.message });
        }
        return finish(500, { error: result.error.message });
      }

      if (req.method === "POST" && pathname === "/v1/script") {
        if (remoteIsReadonly()) {
          return finish(200, { ok: false, error: REMOTE_READONLY_ERROR });
        }
        const raw = await readRequestBody(req);
        let parsed: any = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          return finish(400, { error: "invalid JSON" });
        }
        if (
          !parsed ||
          typeof parsed.script !== "string" ||
          !parsed.script.trim()
        ) {
          return finish(400, { error: "script is required" });
        }
        const result = await runPageAction(
          "script",
          { script: parsed.script },
          remoteActionOptions()
        );
        if (result.ok) {
          return finish(200, {
            success: true,
            result: result.data ? result.data.result : undefined,
          });
        }
        return finish(200, {
          success: false,
          error:
            result.error.code === "user_cancelled"
              ? "User cancelled"
              : result.error.message,
        });
      }

      if (req.method === "POST" && pathname === "/v1/tool") {
        const raw = await readRequestBody(req);
        let parsed: any = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          return finish(400, { error: "invalid JSON" });
        }
        const toolName =
          parsed && typeof parsed.tool === "string" ? parsed.tool.trim() : "";
        const toolArgs: Record<string, unknown> =
          parsed &&
          parsed.args &&
          typeof parsed.args === "object" &&
          !Array.isArray(parsed.args)
            ? (parsed.args as Record<string, unknown>)
            : {};
        // Read-only gate: read_only tools pass, everything else (including
        // unknown tools and sensitive script/upload_file) is refused here
        // without a dialog and without acting.
        if (remoteIsReadonly() && toolTier(toolName, toolArgs) !== "read_only") {
          return finish(200, {
            ok: false,
            error: REMOTE_READONLY_ERROR,
            snapshotId: "",
            dialogs: [],
          });
        }
        const result = await runPageAction(toolName, toolArgs, remoteActionOptions());
        const wantedTabId =
          typeof toolArgs["tabId"] === "string" ? toolArgs["tabId"].trim() : "";
        const snapshotTab = wantedTabId ? getTab(wantedTabId) : getActiveTab();
        const envelope: {
          ok: boolean;
          data?: any;
          error?: ActionError;
          snapshotId: string;
          dialogs: any[];
        } = {
          ok: result.ok,
          snapshotId: (snapshotTab && snapshotTab.snapshotId) || "",
          dialogs: Array.isArray(result.dialogs) ? result.dialogs : [],
        };
        if (result.ok) envelope.data = result.data;
        else envelope.error = result.error;
        return finish(200, envelope);
      }

      return finish(404, { error: "not found" });
    } catch (error: any) {
      console.error("[Remote] request failed:", error?.message || error);
      return finish(500, { error: error?.message || String(error) });
    }
  });

  server.on("error", (error: any) => {
    console.error("[Remote] listener error:", error?.message || error);
  });
  server.on("close", () => {
    if (remoteServer === server) remoteServer = null;
  });
  remoteServer = server;
  server.listen(REMOTE_CONTROL_PORT, REMOTE_CONTROL_HOST, () => {
    console.log(
      `[Remote] listening on http://${REMOTE_CONTROL_HOST}:${REMOTE_CONTROL_PORT}`
    );
  });
}

/** Rotate the remote token: new 32-byte hex, written 0600, cached in memory. */
function rotateRemoteToken(): string {
  const newValue = crypto.randomBytes(32).toString("hex");
  const file = remoteTokenFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token: newValue }), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  } catch (error: any) {
    console.error(
      "[Remote] Failed to write token file:",
      error?.message || error
    );
  }
  remoteTokenCache = newValue;
  return newValue;
}

ipcMain.handle("auto-approve-set", async (_event, enabled: unknown) => {
  uiAutoApprove = enabled === true;
  return { ok: true, autoApprove: uiAutoApprove };
});

ipcMain.handle("remote-control-status", async () => remoteControlStatus());

ipcMain.handle("remote-control-config-set", async (event, args: any) => {
  const patch = args && typeof args === "object" ? (args as any) : {};
  if (typeof patch.enabled === "boolean") remoteConfig.enabled = patch.enabled;
  if (typeof patch.readonly === "boolean") {
    remoteConfig.readonly = patch.readonly;
  }
  saveRemoteConfig();
  if (!remoteConfig.enabled) {
    stopRemoteControl();
  } else if (!remoteServer) {
    startRemoteControl();
  }
  return remoteControlStatus();
});

ipcMain.handle("remote-control-rotate-token", async () => {
  const newValue = rotateRemoteToken();
  // Audit the rotation only: the token value is never written to the log.
  appendAuditRecord({
    ts: new Date().toISOString(),
    source: "renderer",
    tool: "remote-control",
    argsPreview: "",
    pageUrl: "",
    host: "",
    decision: "token_rotated",
    event: "token_rotated",
  });
  return { token: newValue };
});

/**
 * Slice 7: connect helpers, external opens, update check, privacy, downloads
 * and the memory saver (tab sleeping).
 */

const HERMES_CONNECT_TIMEOUT_MS = 15_000;

type HermesConnectError = { code: string; message: string; hint: string };
type HermesConnectResult = {
  ok: boolean;
  latencyMs: number;
  reply?: string;
  error?: HermesConnectError;
};

/**
 * Friendly connection test: one tiny chat completion against `baseUrl`.
 * Keys passed in the args win; otherwise the stored key is used. A request
 * without any key is still attempted (the gateway answers 401 → `auth`).
 */
ipcMain.handle("hermes-connect-test", async (event, args: any): Promise<HermesConnectResult> => {
  const startedAt = Date.now();
  const baseUrl = String(args?.baseUrl || "").trim();
  const profile = String(args?.profile || "").trim();
  const model = String(args?.model || "").trim();
  const argKey = typeof args?.apiKey === "string" ? args.apiKey.trim() : "";
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      error: {
        code: "not_found",
        message: "This URL doesn't look like a Hermes API — it usually ends with /v1",
        hint: "Example base URL: http://127.0.0.1:8642/v1",
      },
    };
  }

  let chatUrl = "";
  try {
    chatUrl = hermesEndpoints(baseUrl, profile).url;
  } catch (error: any) {
    return {
      ok: false,
      latencyMs: 0,
      error: {
        code: "not_found",
        message: "This URL doesn't look like a Hermes API — it usually ends with /v1",
        hint: error?.message || "Example base URL: http://127.0.0.1:8642/v1",
      },
    };
  }

  let apiKey = argKey;
  if (!apiKey) {
    try {
      apiKey = readHermesKey() || "";
    } catch {
      apiKey = "";
    }
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Timed out"));
  }, HERMES_CONNECT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: model || "hermes-agent",
        messages: [{ role: "user", content: "Reply with: pong" }],
        max_tokens: 32,
        temperature: 0,
        stream: false,
      }),
      signal: controller.signal,
    });
  } catch (error: any) {
    clearTimeout(timer);
    const latencyMs = Date.now() - startedAt;
    if (timedOut || controller.signal.aborted) {
      return {
        ok: false,
        latencyMs,
        error: {
          code: "timeout",
          message: "The gateway didn't answer within 15 s",
          hint: "Check the gateway is running and on the same Tailscale network.",
        },
      };
    }
    return {
      ok: false,
      latencyMs,
      error: {
        code: "unreachable",
        message: `Can't reach the gateway at ${baseUrl}. Is it running and on the same Tailscale network?`,
        hint: "Check the base URL in Settings → Hermes (no trailing slash needed).",
      },
    };
  }

  try {
    const latencyMs = Date.now() - startedAt;
    const body = await response.text();
    if (!response.ok) {
      const failure = describeHermesFailure(response.status, body);
      return {
        ok: false,
        latencyMs,
        error: { code: failure.code, message: failure.friendly, hint: failure.hint },
      };
    }
    let data: any = null;
    try {
      data = body ? JSON.parse(body) : null;
    } catch {
      data = null;
    }
    const choice =
      Array.isArray(data?.choices) && data.choices.length > 0 ? data.choices[0] : null;
    if (!choice) {
      const failure = describeHermesFailure(404, body);
      return {
        ok: false,
        latencyMs,
        error: { code: failure.code, message: failure.friendly, hint: failure.hint },
      };
    }
    const reply = String(choice?.message?.content ?? "").trim().slice(0, 200);
    const finishReason = String(choice?.finish_reason || "stop");
    if (finishReason === "error" || finishReason === "cancelled") {
      const errorCode =
        typeof data?.hermes?.error_code === "string" && data.hermes.error_code
          ? data.hermes.error_code
          : "unknown";
      return {
        ok: false,
        latencyMs,
        error: {
          code: errorCode,
          message:
            String(data?.hermes?.error || "").trim() ||
            `The gateway ended the turn with finish_reason "${finishReason}"`,
          hint: "Check the gateway logs on the host, then try again.",
        },
      };
    }
    return { ok: true, latencyMs, reply };
  } catch (error: any) {
    if (timedOut) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: {
          code: "timeout",
          message: "The gateway didn't answer within 15 s",
          hint: "Check the gateway is running and on the same Tailscale network.",
        },
      };
    }
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: {
        code: "unknown",
        message: error?.message || String(error),
        hint: "Check the gateway logs on the host, then try again.",
      },
    };
  } finally {
    clearTimeout(timer);
  }
});

const LMSTUDIO_BASE_URLS = [
  "http://127.0.0.1:1234/v1",
  "http://localhost:1234/v1",
];
const LMSTUDIO_DETECT_TIMEOUT_MS = 2500;

/** Probe the two loopback LM Studio URLs; never throws. */
ipcMain.handle("lmstudio-detect", async () => {
  let lastError = "No LM Studio server found on 127.0.0.1:1234 or localhost:1234";
  for (const base of LMSTUDIO_BASE_URLS) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Timed out")),
      LMSTUDIO_DETECT_TIMEOUT_MS
    );
    try {
      const response = await fetch(`${base}/models`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const body = await response.text();
      if (!response.ok) {
        lastError = `LM Studio at ${base} answered HTTP ${response.status}`;
        continue;
      }
      let data: any = null;
      try {
        data = body ? JSON.parse(body) : null;
      } catch {
        data = null;
      }
      const models: string[] = Array.isArray(data?.data)
        ? data.data
            .map((entry: any) => (typeof entry?.id === "string" ? entry.id : ""))
            .filter((id: string) => id.length > 0)
        : [];
      return { reachable: true, models, baseUrl: base };
    } catch (error: any) {
      lastError = controller.signal.aborted
        ? `LM Studio did not answer at ${base} within 2.5 s`
        : `LM Studio is not answering at ${base}: ${error?.message || String(error)}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { reachable: false, models: [], error: lastError };
});

/** Slice 7: open an https link in the system browser (renderer requests only). */
ipcMain.handle("open-external", async (event, rawUrl: string) => {
  const value = String(rawUrl || "").trim();
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "Only https links can be opened" };
    }
  } catch {
    return { ok: false, error: "Invalid URL" };
  }
  try {
    await shell.openExternal(value);
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

const UPDATE_CHECK_URL =
  "https://api.github.com/repos/kaduxo/AI-Browser/releases/latest";
const UPDATE_CHECK_TIMEOUT_MS = 2500;

function parseSemverParts(
  raw: string
): { nums: [number, number, number]; pre: string } | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(
    String(raw || "").trim()
  );
  if (!match) return null;
  return {
    nums: [Number(match[1]) || 0, Number(match[2]) || 0, Number(match[3]) || 0],
    pre: match[4] || "",
  };
}

/** 1 when a > b, -1 when a < b, 0 when equal (missing parts count as 0). */
function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

/** Check the latest GitHub release against app.getVersion(); never throws. */
ipcMain.handle("update-check", async () => {
  let current = "";
  try {
    current = app.getVersion();
  } catch {
    current = "";
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Timed out"));
  }, UPDATE_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(UPDATE_CHECK_URL, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `AI-Browser/${current || "0.0.0"}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        current,
        available: false,
        error: `GitHub answered HTTP ${response.status}`,
      };
    }
    const data: any = await response.json().catch(() => null);
    const tag = typeof data?.tag_name === "string" ? data.tag_name.trim() : "";
    const latest = tag.replace(/^v/i, "");
    const url = typeof data?.html_url === "string" ? data.html_url : "";
    if (!latest) {
      return { current, available: false, error: "No release tag found" };
    }
    const available = compareSemver(latest, current) > 0;
    return { current, latest, tag, url, available };
  } catch (error: any) {
    return {
      current,
      available: false,
      error: timedOut
        ? "The update check timed out"
        : error?.message || String(error),
    };
  } finally {
    clearTimeout(timer);
  }
});

/** Slice 7: clear cookies/storage and/or the HTTP cache for the default session. */
ipcMain.handle("clear-browsing-data", async (event, what: string) => {
  const mode = what === "cookies" || what === "cache" || what === "all" ? what : "all";
  try {
    if (mode === "cookies" || mode === "all") {
      await session.defaultSession.clearStorageData({
        storages: [
          "cookies",
          "localstorage",
          "indexdb",
          "serviceworkers",
          "cachestorage",
        ],
      });
    }
    if (mode === "cache" || mode === "all") {
      await session.defaultSession.clearCache();
    }
    return { ok: true };
  } catch (error: any) {
    console.error("[Privacy] clear-browsing-data failed:", error?.message || error);
    return { ok: false, error: error?.message || String(error) };
  }
});

/**
 * Slice 7: downloads — ring buffer (last 50) fed by the default session's
 * `will-download`, plus events + IPC for list/cancel/open/clear.
 */

type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";
type DownloadRecord = {
  id: string;
  filename: string;
  url: string;
  totalBytes: number;
  receivedBytes: number;
  state: DownloadState;
  path?: string;
  startedAt: number;
};

const DOWNLOADS_MAX = 50;
const DOWNLOAD_EMIT_INTERVAL_MS = 250;
const downloads: DownloadRecord[] = [];
const downloadItems = new Map<string, DownloadItem>();
let downloadSeq = 0;

function downloadsPayload(): { downloads: DownloadRecord[] } {
  return { downloads: downloads.map((record) => ({ ...record })) };
}

function emitDownloadsUpdated(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("downloads-updated", downloadsPayload());
  } catch (error: any) {
    console.error("[Downloads] emit failed:", error?.message || error);
  }
}

function findDownload(id: unknown): DownloadRecord | null {
  const wanted = typeof id === "string" ? id.trim() : "";
  if (!wanted) return null;
  return downloads.find((record) => record.id === wanted) || null;
}

function setupDownloads(): void {
  session.defaultSession.on("will-download", (event, item) => {
    try {
      downloadSeq += 1;
      const id = `dl${downloadSeq}`;
      const record: DownloadRecord = {
        id,
        filename: item.getFilename(),
        url: item.getURL(),
        totalBytes: item.getTotalBytes(),
        receivedBytes: item.getReceivedBytes(),
        state: "progressing",
        startedAt: Date.now(),
      };
      try {
        const savePath = item.getSavePath();
        if (savePath) record.path = savePath;
      } catch {
        /* path may not be known yet */
      }
      downloads.push(record);
      if (downloads.length > DOWNLOADS_MAX) {
        downloads.splice(0, downloads.length - DOWNLOADS_MAX);
      }
      downloadItems.set(id, item);
      emitDownloadsUpdated();

      let lastEmitAt = Date.now();
      item.on("updated", (updateEvent, state) => {
        try {
          record.receivedBytes = item.getReceivedBytes();
          record.totalBytes = item.getTotalBytes();
          const name = item.getFilename();
          if (name) record.filename = name;
          if (state === "interrupted") record.state = "interrupted";
          const now = Date.now();
          if (now - lastEmitAt >= DOWNLOAD_EMIT_INTERVAL_MS) {
            lastEmitAt = now;
            emitDownloadsUpdated();
          }
        } catch {
          /* progress updates must never break the download */
        }
      });

      item.once("done", (doneEvent, state) => {
        try {
          record.receivedBytes = item.getReceivedBytes();
          record.totalBytes = item.getTotalBytes();
          record.state =
            state === "completed"
              ? "completed"
              : state === "cancelled"
              ? "cancelled"
              : "interrupted";
          try {
            const savePath = item.getSavePath();
            if (savePath) record.path = savePath;
          } catch {
            /* ignore */
          }
          downloadItems.delete(id);
          emitDownloadsUpdated();
        } catch (error: any) {
          console.error("[Downloads] done handler failed:", error?.message || error);
        }
      });
    } catch (error: any) {
      console.error("[Downloads] will-download failed:", error?.message || error);
    }
  });
}

ipcMain.handle("downloads-list", async () => downloadsPayload());

ipcMain.handle("download-cancel", async (event, id: string) => {
  const record = findDownload(id);
  const item = record ? downloadItems.get(record.id) : undefined;
  if (!record || !item) return { ok: false };
  try {
    item.cancel();
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

ipcMain.handle("download-open", async (event, id: string) => {
  const record = findDownload(id);
  if (!record) return { ok: false, error: "Download not found" };
  if (record.state !== "completed") {
    return { ok: false, error: "This download hasn't finished yet" };
  }
  const filePath = record.path || "";
  if (!filePath) return { ok: false, error: "No file was saved for this download" };
  try {
    const openError = await shell.openPath(filePath);
    return openError ? { ok: false, error: openError } : { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

ipcMain.handle("downloads-clear", async () => {
  for (let i = downloads.length - 1; i >= 0; i -= 1) {
    if (downloads[i].state !== "progressing") downloads.splice(i, 1);
  }
  emitDownloadsUpdated();
  return { ok: true };
});

/**
 * Slice 7: memory saver. Inactive tabs idle longer than `tabSleepMinutes` are
 * frozen via the DevTools protocol (debugger stays attached while sleeping);
 * selecting the tab thaws it and detaches. Setting persisted in
 * userData/tab-sleep.json as `{ minutes }` (0 = off, the default).
 */

const TAB_SLEEP_TICK_MS = 60_000;
const TAB_SLEEP_MAX_MINUTES = 24 * 60;
let tabSleepMinutes = 0;
let tabSleepTimer: ReturnType<typeof setInterval> | null = null;

function tabSleepFile(): string {
  return path.join(app.getPath("userData"), "tab-sleep.json");
}

function loadTabSleepSetting(): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(tabSleepFile(), "utf8"));
    if (parsed && typeof parsed.minutes === "number" && Number.isFinite(parsed.minutes)) {
      tabSleepMinutes = clampInt(parsed.minutes, 0, TAB_SLEEP_MAX_MINUTES);
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      console.error("[Sleep] Failed to load tab-sleep.json:", error?.message || error);
    }
  }
}

function saveTabSleepSetting(): void {
  const file = tabSleepFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ minutes: tabSleepMinutes }, null, 2),
      { encoding: "utf8", mode: 0o600 }
    );
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  } catch (error: any) {
    console.error("[Sleep] Failed to save tab-sleep.json:", error?.message || error);
  }
}

/** Freeze a tab. The debugger stays attached while it sleeps. */
async function sleepTab(tab: TabState): Promise<void> {
  if (tab.sleeping) return;
  try {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach("1.3");
    await dbg.sendCommand("Page.setWebLifecycleState", { state: "frozen" });
    tab.sleeping = true;
  } catch (error: any) {
    console.warn("[Sleep] Could not sleep tab:", error?.message || error);
    tab.sleeping = false;
    try {
      const wc = tab.view.webContents;
      if (wc.debugger.isAttached()) wc.debugger.detach();
    } catch {
      /* already gone */
    }
  }
}

/** Thaw a tab (safe to call on an awake tab — it only refreshes activity). */
async function wakeTab(tab: TabState): Promise<void> {
  tab.lastActiveAt = Date.now();
  if (!tab.sleeping) return;
  tab.sleeping = false;
  try {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    if (wc.debugger.isAttached()) {
      try {
        await wc.debugger.sendCommand("Page.setWebLifecycleState", { state: "active" });
      } catch {
        /* page may already be active */
      }
      try {
        wc.debugger.detach();
      } catch {
        /* best effort */
      }
    }
  } catch (error: any) {
    console.warn("[Sleep] Could not wake tab:", error?.message || error);
  }
}

function sweepSleepingTabs(): void {
  const minutes = tabSleepMinutes;
  if (!minutes || minutes <= 0) return;
  const cutoff = Date.now() - minutes * 60_000;
  for (const tab of tabs) {
    if (tab.id === activeTabId) {
      tab.lastActiveAt = Date.now();
      continue;
    }
    if (tab.sleeping) continue;
    if (tab.lastActiveAt > cutoff) continue;
    void sleepTab(tab).then(() => {
      if (tab.sleeping) emitTabsUpdated();
    });
  }
}

function startTabSleepTimer(): void {
  if (tabSleepTimer) {
    clearInterval(tabSleepTimer);
    tabSleepTimer = null;
  }
  tabSleepTimer = setInterval(() => {
    try {
      sweepSleepingTabs();
    } catch (error: any) {
      console.error("[Sleep] sweep failed:", error?.message || error);
    }
  }, TAB_SLEEP_TICK_MS);
}

ipcMain.handle("tab-sleep-set", async (event, args: any) => {
  const raw = args && typeof args === "object" ? Number((args as any).minutes) : 0;
  tabSleepMinutes = Number.isFinite(raw) ? clampInt(raw, 0, TAB_SLEEP_MAX_MINUTES) : 0;
  saveTabSleepSetting();
  if (tabSleepMinutes <= 0) {
    // Turning the feature off wakes everything that was frozen.
    for (const tab of tabs) {
      if (tab.sleeping) {
        void wakeTab(tab).then(() => emitTabsUpdated());
      }
    }
  }
  return { ok: true, minutes: tabSleepMinutes };
});

ipcMain.handle("tab-sleep-get", async () => ({ minutes: tabSleepMinutes }));

/**
 * App lifecycle
 */

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    loadRemoteConfig();
    loadPermissionRules();
    loadTabSleepSetting();
    setupAdBlocker();
    setupNetworkRecorder();
    setupDownloads();
    createWindow();
    startRemoteControl();
    startTabSleepTimer();
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Log unhandled errors
process.on("uncaughtException", (error) => {
  console.error("[Main Process] Uncaught exception:", error);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error(
    "[Main Process] Unhandled rejection at:",
    promise,
    "reason:",
    reason
  );
});
