/**
 * Renderer Process - UI Logic and AI Integration
 * Handles user interactions, AI API calls, and UI updates
 */

// Type definitions are declared in preload.ts and available globally

/**
 * AI Configuration and State
 */
interface AISettings {
  provider: "lmstudio" | "anthropic" | "hermes";
  apiEndpoint: string;
  modelName: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
  hermesBaseUrl?: string;
  hermesModel?: string;
  hermesProfile?: string;
  temperature: number;
  maxTokens: number;
}

interface Message {
  role: "user" | "assistant" | "system";
  content: string;
}

interface PageContext {
  url: string;
  title: string;
  content?: string;
}

interface Bookmark {
  id: string;
  title: string;
  url: string;
  timestamp: number;
}

interface AgentAction {
  tool: string;
  args: Record<string, unknown>;
}

// Multi-tab strip state (mirrors the main-process tab payload)
interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  favicon?: string | null;
  // Slice 7: memory-saver marker (main marks frozen tabs)
  sleeping?: boolean;
}

interface TabsPayload {
  tabs: TabInfo[];
  activeTabId: string | null;
}

interface TabsAPI {
  list: () => Promise<TabsPayload>;
  create: (url?: string) => Promise<unknown>;
  close: (id: string) => Promise<unknown>;
  select: (id: string) => Promise<unknown>;
  move?: (id: string, index: number) => Promise<unknown>;
  onUpdated: (callback: (payload: TabsPayload) => void) => void;
}

// Slice 6: layout bridge (main owns the WebContentsView bounds; preload may lag).
interface LayoutAPI {
  set: (partial: {
    sidebarWidth?: number;
    sidebarCollapsed?: boolean;
    toolbarHeight?: number;
    tabBarHeight?: number;
  }) => Promise<{ ok: boolean }>;
}

// Slice 6: navigation extras (Ctrl/Cmd+L focus shortcut relayed by main).
interface NavigationExtrasAPI {
  onFocusUrlBar?: (callback: () => void) => void;
}

// Slice 6: themes, sidebar bounds and toast helpers.
type ThemeName = "midnight" | "aurora" | "daylight" | "solar" | "amoled";
type ToastKind = "info" | "success" | "error";

const THEMES: ThemeName[] = ["midnight", "aurora", "daylight", "solar", "amoled"];
const THEME_LABELS: Record<ThemeName, string> = {
  midnight: "Midnight",
  aurora: "Aurora",
  daylight: "Daylight",
  solar: "Solar",
  amoled: "AMOLED",
};
const LIGHT_THEMES: ThemeName[] = ["daylight", "solar"];
const DEFAULT_THEME: ThemeName = "midnight";
const SIDEBAR_MIN_WIDTH = 300;
const SIDEBAR_MAX_WIDTH = 640;
const SIDEBAR_DEFAULT_WIDTH = 450;
const TOAST_DURATION_MS = 2500;

function isThemeName(value: unknown): value is ThemeName {
  return typeof value === "string" && (THEMES as string[]).includes(value);
}

/**
 * Small auto-dismissing confirmation toast (bottom-right #toast-container).
 * Built with textContent only — never innerHTML.
 */
function showToast(message: string, kind: ToastKind = "info"): void {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = kind === "info" ? "toast" : `toast toast-${kind}`;
  toast.setAttribute("role", "status");

  const text = document.createElement("span");
  text.textContent = message;
  toast.appendChild(text);
  container.appendChild(toast);

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    toast.classList.add("leaving");
    window.setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 220);
  };

  toast.addEventListener("click", dismiss);
  window.setTimeout(dismiss, TOAST_DURATION_MS);
}

// Slice 4 streaming Hermes bridge (preload gains chatStream/onChunk/abort(requestId)).
interface HermesChatArgs {
  baseUrl: string;
  profile?: string;
  model?: string;
  messages: { role: string; content: string }[];
  temperature?: number;
  maxTokens?: number;
}

interface HermesChatResult {
  content?: string;
  finishReason?: string;
  errorCode?: string | null;
  iterationBudgetExhausted?: boolean;
}

interface HermesChunkPayload {
  requestId: string;
  delta: string;
}

interface HermesStreamAPI {
  chat: (args: HermesChatArgs) => Promise<HermesChatResult>;
  chatStream: (args: HermesChatArgs & { requestId: string }) => Promise<HermesChatResult>;
  onChunk: (callback: (data: HermesChunkPayload) => void) => void;
  // Slice 7: live tool-call timeline + reasoning deltas (optional: preload may lag)
  onToolEvent?: (callback: (data: HermesToolEventPayload) => void) => unknown;
  onReasoning?: (callback: (data: HermesReasoningPayload) => void) => unknown;
  abort: (requestId?: string) => Promise<unknown>;
}

// Slice 4 saved conversations bridge.
interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string | number;
  messageCount?: number;
}

interface ConversationRecord {
  id: string;
  title: string;
  updatedAt: string | number;
  messages: { role: string; content: string }[];
}

interface ConversationsAPI {
  list: () => Promise<{ conversations: ConversationSummary[] }>;
  get: (id: string) => Promise<ConversationRecord | null>;
  save: (args: {
    id?: string;
    title: string;
    messages: { role: string; content: string }[];
  }) => Promise<{ id: string; title: string; updatedAt: string | number }>;
  remove: (id: string) => Promise<{ ok: boolean }>;
}

// Slice 5 remote control bridge (preload exposes remote {status, setConfig,
// rotateToken}; resolved through unknown so this file compiles while preload
// lags behind).
interface RemoteControlStatus {
  enabled: boolean;
  readonly: boolean;
  host?: string;
  port?: number;
}

interface RemoteControlConfig {
  enabled?: boolean;
  readonly?: boolean;
}

interface RemoteControlAPI {
  status: () => Promise<RemoteControlStatus>;
  setConfig: (config: RemoteControlConfig) => Promise<RemoteControlStatus>;
  rotateToken: () => Promise<{ token: string }>;
}

// Slice 5 persistent per-site permission rules bridge.
interface PermissionRule {
  key: string;
  tool: string;
  host: string;
}

interface PermissionsAPI {
  list: () => Promise<{ rules: PermissionRule[] }>;
  revoke: (key: string) => Promise<{ ok: boolean }>;
}

// =====================================================================
// Slice 7: friendly UI bridges + payload types. Every slice-7 preload
// function is resolved through unknown (preload.ts may lag behind), and the
// renderer never throws when a bridge is missing.
// =====================================================================

interface HermesToolEventPayload {
  requestId: string;
  tool?: string;
  emoji?: string;
  label?: string;
  toolCallId?: string;
  status?: string;
}

interface HermesReasoningPayload {
  requestId: string;
  delta: string;
}

interface LmStudioDetectResult {
  reachable: boolean;
  models: string[];
  error?: string;
  /** Which of the candidate base URLs answered (main may include it). */
  baseUrl?: string;
}

interface HermesConnectArgs {
  baseUrl: string;
  apiKey?: string;
  profile?: string;
  model?: string;
}

interface HermesConnectError {
  code?: string;
  message?: string;
  hint?: string;
}

interface HermesConnectResult {
  ok: boolean;
  latencyMs?: number;
  reply?: string;
  error?: HermesConnectError;
}

interface UpdateCheckResult {
  current?: string;
  latest?: string;
  url?: string;
  available?: boolean;
  error?: string;
}

interface DownloadRecord {
  id: string;
  filename: string;
  url?: string;
  totalBytes?: number;
  receivedBytes?: number;
  state?: string;
  path?: string;
  startedAt?: number;
}

interface AgentActivityRow {
  el: HTMLElement;
  labelEl: HTMLElement;
  statusEl: HTMLElement;
  emoji: string;
  label: string;
  done: boolean;
}

interface ToolCallSummary {
  emoji: string;
  label: string;
  done: boolean;
}

interface TurnExtras {
  reasoning?: string;
  tools?: ToolCallSummary[];
}

type AnyFunction = (...args: unknown[]) => unknown;

function electronApiRoot(): Record<string, unknown> | null {
  const api = (window as unknown as { electronAPI?: unknown }).electronAPI;
  return api && typeof api === "object" ? (api as Record<string, unknown>) : null;
}

/**
 * Locate a preload bridge function under any candidate name, either at the
 * root of window.electronAPI or inside a candidate namespace object. Returns
 * null when preload has not exposed it (callers degrade gracefully).
 */
function findBridgeFunction(
  names: string[],
  namespaces: string[] = []
): AnyFunction | null {
  const root = electronApiRoot();
  if (!root) return null;
  for (const name of names) {
    const candidate = root[name];
    if (typeof candidate === "function") {
      return (candidate as AnyFunction).bind(root);
    }
  }
  for (const ns of namespaces) {
    const group = root[ns];
    if (!group || typeof group !== "object") continue;
    const record = group as Record<string, unknown>;
    for (const name of names) {
      const candidate = record[name];
      if (typeof candidate === "function") {
        return (candidate as AnyFunction).bind(group);
      }
    }
  }
  return null;
}

async function callBridge<T>(
  names: string[],
  namespaces: string[],
  ...args: unknown[]
): Promise<T | null> {
  const fn = findBridgeFunction(names, namespaces);
  if (!fn) return null;
  try {
    const result = await (fn(...args) as Promise<T> | T);
    return (result as T) ?? null;
  } catch (error) {
    console.error(`[Bridge] ${names[0]} failed:`, error);
    return null;
  }
}

function bridgeLmStudioDetect(): Promise<LmStudioDetectResult | null> {
  return callBridge<LmStudioDetectResult>(
    ["lmstudioDetect", "lmStudioDetect", "lmstudio-detect", "detectLmStudio"],
    ["lmstudio", "hermes", "app", "system", "onboarding"]
  );
}

function bridgeHermesConnectTest(
  args: HermesConnectArgs
): Promise<HermesConnectResult | null> {
  return callBridge<HermesConnectResult>(
    ["hermesConnectTest", "hermes-connect-test", "connectTest", "hermesConnect"],
    ["hermes", "app", "system"],
    args
  );
}

/**
 * Open an https URL in the user's real browser. Uses the open-external bridge
 * when present; falls back to a new window. Never opens non-https URLs.
 */
function bridgeOpenExternal(url: string): void {
  const safe = (url || "").trim();
  if (!/^https:\/\//i.test(safe)) return;
  const fn = findBridgeFunction(
    ["openExternal", "open-external", "openUrl"],
    ["shell", "app", "system", "navigation"]
  );
  if (fn) {
    try {
      const pending = fn(safe);
      if (pending && typeof (pending as Promise<unknown>).catch === "function") {
        (pending as Promise<unknown>).catch((error: unknown) =>
          console.error("[Bridge] open-external failed:", error)
        );
      }
      return;
    } catch (error) {
      console.error("[Bridge] open-external failed:", error);
    }
  }
  window.open(safe, "_blank", "noopener,noreferrer");
}

function bridgeUpdateCheck(): Promise<UpdateCheckResult | null> {
  return callBridge<UpdateCheckResult>(
    ["updateCheck", "update-check", "checkForUpdates"],
    ["app", "system", "updates"]
  );
}

function bridgeClearBrowsingData(
  what: "cookies" | "cache" | "all"
): Promise<{ ok?: boolean } | null> {
  return callBridge<{ ok?: boolean }>(
    ["clearBrowsingData", "clear-browsing-data"],
    ["privacy", "browser", "app", "session"],
    what
  );
}

function bridgeTabSleepSet(minutes: number): Promise<unknown> {
  return callBridge<unknown>(
    ["set", "tabSleepSet", "tab-sleep-set", "setTabSleep"],
    ["tabSleep", "tabs", "browser", "app", "settings"],
    { minutes }
  );
}

function bridgeTabSleepGet(): Promise<{ minutes?: number } | null> {
  return callBridge<{ minutes?: number }>(
    ["get", "tabSleepGet", "tab-sleep-get", "getTabSleep"],
    ["tabSleep", "tabs", "browser", "app", "settings"]
  );
}

function normalizeDownloadRecords(payload: unknown): DownloadRecord[] {
  let list: unknown = payload;
  if (payload && !Array.isArray(payload) && typeof payload === "object") {
    list = (payload as { downloads?: unknown }).downloads;
  }
  if (!Array.isArray(list)) return [];
  const records: DownloadRecord[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id) continue;
    records.push({
      id: record.id,
      filename:
        typeof record.filename === "string" && record.filename
          ? record.filename
          : "download",
      url: typeof record.url === "string" ? record.url : undefined,
      totalBytes:
        typeof record.totalBytes === "number" ? record.totalBytes : undefined,
      receivedBytes:
        typeof record.receivedBytes === "number"
          ? record.receivedBytes
          : undefined,
      state:
        typeof record.state === "string" ? record.state : undefined,
      path: typeof record.path === "string" ? record.path : undefined,
      startedAt:
        typeof record.startedAt === "number" ? record.startedAt : undefined,
    });
  }
  return records;
}

function bridgeDownloadsList(): Promise<DownloadRecord[] | null> {
  const fn = findBridgeFunction(
    ["list", "downloadsList", "downloads-list"],
    ["downloads", "downloadsAPI", "downloadsApi"]
  );
  if (!fn) return Promise.resolve(null);
  try {
    const result = fn();
    return Promise.resolve(result)
      .then((payload) => normalizeDownloadRecords(payload))
      .catch((error: unknown) => {
        console.error("[Bridge] downloads-list failed:", error);
        return [] as DownloadRecord[];
      });
  } catch (error) {
    console.error("[Bridge] downloads-list failed:", error);
    return Promise.resolve(null);
  }
}

function bridgeDownloadAction(
  names: string[],
  id: string
): void {
  const fn = findBridgeFunction(names, ["downloads", "downloadsAPI", "downloadsApi"]);
  if (!fn) return;
  try {
    const pending = fn(id);
    if (pending && typeof (pending as Promise<unknown>).catch === "function") {
      (pending as Promise<unknown>).catch((error: unknown) =>
        console.error(`[Bridge] ${names[0]} failed:`, error)
      );
    }
  } catch (error) {
    console.error(`[Bridge] ${names[0]} failed:`, error);
  }
}

function bridgeDownloadsClear(): void {
  bridgeDownloadAction(["clear", "downloadsClear", "downloads-clear"], "");
}

function bridgeOnDownloadsUpdated(
  callback: (downloads: DownloadRecord[]) => void
): boolean {
  const root = electronApiRoot();
  if (!root) return false;
  const candidates: Array<{ target: Record<string, unknown>; names: string[] }> = [];
  for (const ns of ["downloads", "downloadsAPI", "downloadsApi"]) {
    const group = root[ns];
    if (group && typeof group === "object") {
      candidates.push({
        target: group as Record<string, unknown>,
        names: ["onUpdated", "onDownloadsUpdated", "onDownloadsUpdate"],
      });
    }
  }
  candidates.push({
    target: root,
    names: ["onDownloadsUpdated", "onDownloadsUpdate"],
  });
  for (const candidate of candidates) {
    for (const name of candidate.names) {
      const fn = candidate.target[name];
      if (typeof fn !== "function") continue;
      try {
        (fn as AnyFunction).call(candidate.target, (payload: unknown) => {
          callback(normalizeDownloadRecords(payload));
        });
        return true;
      } catch (error) {
        console.error("[Bridge] downloads subscription failed:", error);
      }
    }
  }
  return false;
}

// ---- Friendly error mapping (slice 7) ----

interface FriendlyError {
  message: string;
  hint?: string;
  code?: string;
}

function stripErrorPrefix(raw: string): string {
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, "")
    .replace(/^Error:\s*/i, "")
    .trim();
}

const FRIENDLY_CODE_MESSAGES: Record<string, { message: string; hint?: string }> = {
  unreachable: {
    message: "Can't reach the AI service. Is it running?",
    hint: "For LM Studio, open the app, load a model and start the local server. For Hermes, check the base URL in Settings.",
  },
  auth: {
    message: "The API key was rejected.",
    hint: "Check the key in Settings — on a Hermes gateway it is API_SERVER_KEY.",
  },
  not_found: {
    message: "That endpoint wasn't found.",
    hint: "Check the URL: OpenAI-compatible endpoints usually end with /v1/chat/completions, Hermes ones with /v1.",
  },
  timeout: {
    message: "The request timed out.",
    hint: "Check your network, or try a shorter prompt.",
  },
  rate_limit: {
    message: "The provider is rate-limiting requests.",
    hint: "Wait a moment, then hit Retry.",
  },
  server: {
    message: "The provider had a server error.",
    hint: "Try again in a moment.",
  },
  aborted: {
    message: "The request was stopped.",
  },
  unknown: {
    message: "The request failed.",
  },
};

/**
 * Turn a thrown error (or an IPC rejection) into a plain-language message,
 * optional hint line and code for the inline error card.
 */
function friendlyError(error: unknown): FriendlyError {
  const record =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : null;
  const inlineFriendly =
    record && typeof record.friendly === "string"
      ? record.friendly.trim()
      : "";
  const inlineHint =
    record && typeof record.hint === "string" ? record.hint.trim() : "";
  const inlineCode =
    record && typeof record.errorCode === "string"
      ? record.errorCode
      : record && typeof record.code === "string"
      ? record.code
      : "";

  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
      ? error
      : "";
  const message = stripErrorPrefix(raw);

  if (inlineFriendly) {
    return {
      message: inlineFriendly,
      hint: inlineHint || undefined,
      code: inlineCode || undefined,
    };
  }

  const haystack = `${inlineCode} ${message}`.toLowerCase();
  let code = inlineCode;
  if (!code) {
    if (/unreachable|econnrefused|enotfound|failed to fetch|networkerror|load failed|fetch failed|socket hang up|err_connection/.test(haystack)) code = "unreachable";
    else if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|api key|authentication/.test(haystack)) code = "auth";
    else if (/\b404\b|not found/.test(haystack)) code = "not_found";
    else if (/\b429\b|rate.?limit|too many requests/.test(haystack)) code = "rate_limit";
    else if (/\b5\d\d\b|internal server error|bad gateway|service unavailable/.test(haystack)) code = "server";
    else if (/timeout|timed out|etimedout/.test(haystack)) code = "timeout";
    else if (/abort/.test(haystack)) code = "aborted";
    else code = "unknown";
  }

  const mapped = FRIENDLY_CODE_MESSAGES[code];
  if (mapped && (code !== "unknown" || !message)) {
    return {
      message: mapped.message,
      hint: inlineHint || mapped.hint,
      code,
    };
  }
  return {
    message: message || mapped?.message || "The request failed.",
    hint: inlineHint || mapped?.hint || undefined,
    code,
  };
}

// =====================================================================
// Slice 7: EN/PT UI language dictionary (~core chrome strings)
// =====================================================================

type Lang = "en" | "pt";

const I18N: Record<Lang, Record<string, string>> = {
  en: {
    "toolbar.back": "Back",
    "toolbar.forward": "Forward",
    "toolbar.reload": "Reload",
    "toolbar.urlPlaceholder": "Enter URL or search...",
    "toolbar.summarize": "📄 Summarize",
    "toolbar.extract": "🔍 Extract",
    "toolbar.bookmark": "⭐ Bookmark",
    "toolbar.interrupt": "⛔ INTERRUPT",
    "toolbar.agentMode": "Agent Mode",
    "toolbar.autoApprove": "Auto-Approve",
    "toolbar.autoApproveTitle": "Let AI execute browser actions (local or Hermes agent) without asking for confirmation - scripts and uploads always ask",
    "toolbar.help": "Help (?)",
    "toolbar.helpTitle": "Help and keyboard shortcuts",
    "toolbar.theme": "Cycle theme",
    "toolbar.sidebarShow": "Show sidebar",
    "toolbar.sidebarHide": "Hide sidebar",
    "tab.chat": "💬 Chat",
    "tab.settings": "⚙️ Settings",
    "tab.tools": "🛠️ Tools",
    "tab.bookmarks": "⭐ Bookmarks",
    "chat.new": "New",
    "chat.newTitle": "Start a new conversation",
    "chat.history": "History",
    "chat.historyTitle": "Saved conversations",
    "chat.activity": "Activity",
    "chat.activityTitle": "Activity log",
    "chat.useContext": "Use page context",
    "chat.useSelection": "Use selected text",
    "chat.inputPlaceholder": "Ask AI about this page or anything else...",
    "chat.send": "Send",
    "chat.clear": "Clear",
    "chat.copy": "Copy",
    "chat.regenerate": "Regenerate",
    "chat.delete": "Delete",
    "chat.copied": "Copied to clipboard",
    "chat.copyFailed": "Could not copy",
    "chat.thinking": "Thinking",
    "chat.toolCalls": "tool calls",
    "chip.summarize": "Summarize this page",
    "chip.tab": "What's on this tab?",
    "chip.selection": "Explain my selection",
    "chip.tabs": "Compare open tabs",
    "error.title": "Something went wrong",
    "error.retry": "Retry",
    "error.noRetry": "Nothing to retry yet.",
    "help.title": "Help & shortcuts",
    "help.close": "Close",
    "help.shortcuts": "Keyboard shortcuts",
    "help.key.newTab": "New tab",
    "help.key.closeTab": "Close tab",
    "help.key.reopenTab": "Reopen closed tab",
    "help.key.urlBar": "Focus the address bar",
    "help.key.reload": "Reload the page",
    "help.key.stop": "Stop the current request",
    "help.key.help": "Open this help",
    "help.agent": "Agent mode",
    "help.agentBody": "With Agent mode on, the AI can act on your browser tab: navigate, click, type and run page scripts. Each step arrives as a structured action the app runs for you — and you can stop it at any time with the Interrupt button or Esc.",
    "help.permissions": "Permission tiers",
    "help.permRead": "Read-only — reading the page and snapshotting change nothing.",
    "help.permAsk": "Asks approval — actions that change the page (click, type, navigate…) ask first, and you can allow them for the current site.",
    "help.permAlways": "Always asks — scripts, file uploads and shell commands always need your approval.",
    "help.data": "Where your data lives",
    "help.dataBody": "Settings, theme, language, sidebar width and bookmarks live in this window's localStorage. Conversations are saved locally by the app, and the audit log of every tool action is in the Activity panel.",
    "settings.title": "Settings",
    "settings.appearance": "Appearance",
    "settings.theme": "Theme",
    "settings.language": "Language",
    "settings.appearanceHint": "Colors apply instantly and are remembered on this machine.",
    "settings.provider": "AI Provider",
    "settings.endpoint": "API Endpoint",
    "settings.modelName": "Model Name",
    "settings.apiKey": "API Key",
    "settings.model": "Model",
    "settings.baseUrl": "Base URL",
    "settings.profile": "Profile",
    "settings.temperature": "Temperature (0-1)",
    "settings.maxTokens": "Max Tokens",
    "settings.testConnection": "Test Connection",
    "settings.runSetup": "Run setup again",
    "settings.hermes": "Hermes",
    "settings.remote": "Remote control",
    "settings.browser": "Browser",
    "settings.privacy": "Privacy",
    "settings.adBlock": "Enable Ad Blocker",
    "settings.clearData": "Clear browsing data",
    "settings.clearDataHint": "Cookies, site storage and cache — you will be signed out of sites.",
    "settings.tabSleep": "Sleep inactive tabs after",
    "settings.sleepOff": "Off",
    "settings.sleep15": "15 minutes",
    "settings.sleep30": "30 minutes",
    "settings.sleep60": "60 minutes",
    "settings.downloads": "Downloads",
    "settings.downloadsEmpty": "No downloads yet.",
    "settings.downloadsClear": "Clear list",
    "settings.downloadsOpen": "Open",
    "settings.downloadsCancel": "Cancel",
    "settings.anthropicHint": "Get your API key from console.anthropic.com",
    "settings.hermesKeyHint": "Saved by the app in its user-data folder, never in this window. Leave the field empty to clear the key.",
    "settings.modelPlaceholder": "e.g., llama-2-7b, mistral-7b",
    "settings.agentCardHint": "Blocks common ads and trackers",
    "provider.lmstudio": "LM Studio (Local)",
    "provider.anthropic": "Anthropic (Claude)",
    "provider.hermes": "Hermes (gateway)",
    "language.en": "English",
    "language.pt": "Português",
    "language.saved": "Language saved",
    "activity.title": "Activity log",
    "activity.allowed": "Allowed actions",
    "activity.rulesEmpty": "No always-allow rules yet.",
    "activity.rulesUnavailable": "Allowed actions are unavailable.",
    "activity.revoke": "Revoke",
    "activity.revoked": "Allowed action revoked",
    "activity.revokeFailed": "Could not revoke allowed action",
    "activity.refresh": "Refresh",
    "common.close": "Close",
    "common.cancel": "Cancel",
    "common.ok": "OK",
    "update.available": "available — View release",
    "update.dismiss": "Dismiss",
    "ob.welcomeTitle": "Welcome to AI Browser",
    "ob.welcomeLead": "A private browser with AI in the sidebar.",
    "ob.f1Title": "💬 Chat with the page",
    "ob.f1Body": "Ask about what you're reading — the page is sent with your question.",
    "ob.f2Title": "🤖 Agent mode",
    "ob.f2Body": "Let the AI click, type and navigate for you, with your approval.",
    "ob.f3Title": "🧠 Hermes gateway",
    "ob.f3Body": "Stream answers and watch a live timeline of the tools it uses.",
    "ob.next": "Next",
    "ob.back": "Back",
    "ob.skip": "Skip setup",
    "ob.providerTitle": "Choose your AI provider",
    "ob.lmstudio": "LM Studio",
    "ob.lmstudioDesc": "Runs on this computer. No account, no cloud.",
    "ob.anthropic": "Anthropic",
    "ob.anthropicDesc": "Claude models with your own API key.",
    "ob.hermes": "Hermes",
    "ob.hermesDesc": "A Hermes gateway: streaming answers and live tool calls.",
    "ob.detect": "Detect LM Studio",
    "ob.testConnection": "Test connection",
    "ob.endpoint": "API endpoint",
    "ob.finishTitle": "You're all set",
    "ob.finish": "Start browsing",
    "ob.finishLead": "You can change any of this later in Settings.",
    "ob.complete": "Setup complete",
    "ob.detectPending": "Looking for LM Studio on this computer…",
    "ob.detectUnavailable": "Auto-detect is not available in this build. Enter the endpoint and model by hand.",
    "ob.detectUnreachable": "Couldn't reach LM Studio at http://127.0.0.1:1234. Open LM Studio, load a model and turn on the local server (Developer → Start Server).",
    "ob.detectFoundOne": "✓ Found 1 model in LM Studio.",
    "ob.detectFoundMany": "✓ Found {n} models in LM Studio.",
    "ob.detectNoModel": "LM Studio is running but no model is loaded. Load a model in LM Studio, then detect again.",
    "ob.connecting": "Testing the Hermes gateway…",
    "ob.urlNeeded": "✗ Enter the gateway base URL first.",
    "ob.urlNeededHint": "It usually looks like http://127.0.0.1:8642/v1",
    "ob.testUnavailable": "✗ Connection test is not available in this build.",
    "ob.testUnavailableHint": "The app needs the hermes-connect-test bridge from preload.",
    "ob.connected": "✓ Connected",
    "ob.connectFailed": "Could not connect to the gateway.",
    "privacy.cleared": "Browsing data cleared",
    "privacy.unavailable": "This feature is not available in this build.",
  },
  pt: {
    "toolbar.back": "Voltar",
    "toolbar.forward": "Avançar",
    "toolbar.reload": "Recarregar",
    "toolbar.urlPlaceholder": "Introduza um URL ou pesquise...",
    "toolbar.summarize": "📄 Resumir",
    "toolbar.extract": "🔍 Extrair",
    "toolbar.bookmark": "⭐ Marcador",
    "toolbar.interrupt": "⛔ INTERROMPER",
    "toolbar.agentMode": "Modo agente",
    "toolbar.autoApprove": "Aprovação automática",
    "toolbar.autoApproveTitle": "Deixar a IA executar ações no navegador (local ou agente Hermes) sem pedir confirmação - scripts e uploads continuam a perguntar",
    "toolbar.help": "Ajuda (?)",
    "toolbar.helpTitle": "Ajuda e atalhos de teclado",
    "toolbar.theme": "Mudar tema",
    "toolbar.sidebarShow": "Mostrar barra lateral",
    "toolbar.sidebarHide": "Ocultar barra lateral",
    "tab.chat": "💬 Conversa",
    "tab.settings": "⚙️ Definições",
    "tab.tools": "🛠️ Ferramentas",
    "tab.bookmarks": "⭐ Marcadores",
    "chat.new": "Nova",
    "chat.newTitle": "Iniciar uma nova conversa",
    "chat.history": "Histórico",
    "chat.historyTitle": "Conversas guardadas",
    "chat.activity": "Atividade",
    "chat.activityTitle": "Registo de atividade",
    "chat.useContext": "Usar contexto da página",
    "chat.useSelection": "Usar texto selecionado",
    "chat.inputPlaceholder": "Pergunte à IA sobre esta página ou outra coisa...",
    "chat.send": "Enviar",
    "chat.clear": "Limpar",
    "chat.copy": "Copiar",
    "chat.regenerate": "Regenerar",
    "chat.delete": "Apagar",
    "chat.copied": "Copiado para a área de transferência",
    "chat.copyFailed": "Não foi possível copiar",
    "chat.thinking": "A pensar",
    "chat.toolCalls": "chamadas de ferramentas",
    "chip.summarize": "Resumir esta página",
    "chip.tab": "O que está neste separador?",
    "chip.selection": "Explicar a minha seleção",
    "chip.tabs": "Comparar separadores abertos",
    "error.title": "Algo correu mal",
    "error.retry": "Tentar novamente",
    "error.noRetry": "Ainda não há nada para tentar novamente.",
    "help.title": "Ajuda e atalhos",
    "help.close": "Fechar",
    "help.shortcuts": "Atalhos de teclado",
    "help.key.newTab": "Novo separador",
    "help.key.closeTab": "Fechar separador",
    "help.key.reopenTab": "Reabrir separador fechado",
    "help.key.urlBar": "Focar a barra de endereço",
    "help.key.reload": "Recarregar a página",
    "help.key.stop": "Parar o pedido atual",
    "help.key.help": "Abrir esta ajuda",
    "help.agent": "Modo agente",
    "help.agentBody": "Com o modo agente ligado, a IA pode atuar no seu separador: navegar, clicar, escrever e executar scripts. Cada passo chega como uma ação estruturada que a aplicação executa por si — e pode pará-la a qualquer momento com o botão Interromper ou Esc.",
    "help.permissions": "Níveis de permissão",
    "help.permRead": "Só leitura — ler a página e tirar snapshots não altera nada.",
    "help.permAsk": "Pede aprovação — ações que alteram a página (clicar, escrever, navegar…) pedem primeiro, e pode permiti-las para o site atual.",
    "help.permAlways": "Pede sempre — scripts, envio de ficheiros e comandos de shell precisam sempre da sua aprovação.",
    "help.data": "Onde estão os seus dados",
    "help.dataBody": "Definições, tema, idioma, largura da barra lateral e marcadores ficam no localStorage desta janela. As conversas são guardadas localmente pela aplicação, e o registo de auditoria de cada ação está no painel Atividade.",
    "settings.title": "Definições",
    "settings.appearance": "Aspeto",
    "settings.theme": "Tema",
    "settings.language": "Idioma",
    "settings.appearanceHint": "As cores aplicam-se de imediato e ficam guardadas nesta máquina.",
    "settings.provider": "Fornecedor de IA",
    "settings.endpoint": "Endpoint da API",
    "settings.modelName": "Nome do modelo",
    "settings.apiKey": "Chave da API",
    "settings.model": "Modelo",
    "settings.baseUrl": "URL base",
    "settings.profile": "Perfil",
    "settings.temperature": "Temperatura (0-1)",
    "settings.maxTokens": "Tokens máximos",
    "settings.testConnection": "Testar ligação",
    "settings.runSetup": "Repetir configuração",
    "settings.hermes": "Hermes",
    "settings.remote": "Controlo remoto",
    "settings.browser": "Navegador",
    "settings.privacy": "Privacidade",
    "settings.adBlock": "Ativar bloqueador de anúncios",
    "settings.clearData": "Limpar dados de navegação",
    "settings.clearDataHint": "Cookies, armazenamento de sites e cache — a sessão nos sites será terminada.",
    "settings.tabSleep": "Suspender separadores inativos após",
    "settings.sleepOff": "Nunca",
    "settings.sleep15": "15 minutos",
    "settings.sleep30": "30 minutos",
    "settings.sleep60": "60 minutos",
    "settings.downloads": "Transferências",
    "settings.downloadsEmpty": "Ainda não há transferências.",
    "settings.downloadsClear": "Limpar lista",
    "settings.downloadsOpen": "Abrir",
    "settings.downloadsCancel": "Cancelar",
    "settings.anthropicHint": "Obtenha a chave em console.anthropic.com",
    "settings.hermesKeyHint": "Guardada pela aplicação na pasta de dados, nunca nesta janela. Deixe vazio para apagar a chave.",
    "settings.modelPlaceholder": "ex.: llama-2-7b, mistral-7b",
    "settings.agentCardHint": "Bloqueia anúncios e rastreadores comuns",
    "provider.lmstudio": "LM Studio (Local)",
    "provider.anthropic": "Anthropic (Claude)",
    "provider.hermes": "Hermes (gateway)",
    "language.en": "English",
    "language.pt": "Português",
    "language.saved": "Idioma guardado",
    "activity.title": "Registo de atividade",
    "activity.allowed": "Ações permitidas",
    "activity.rulesEmpty": "Ainda não há regras de permissão automática.",
    "activity.rulesUnavailable": "As ações permitidas não estão disponíveis.",
    "activity.revoke": "Revogar",
    "activity.revoked": "Ação permitida revogada",
    "activity.revokeFailed": "Não foi possível revogar a ação permitida",
    "activity.refresh": "Atualizar",
    "common.close": "Fechar",
    "common.cancel": "Cancelar",
    "common.ok": "OK",
    "update.available": "disponível — Ver versão",
    "update.dismiss": "Dispensar",
    "ob.welcomeTitle": "Bem-vindo ao AI Browser",
    "ob.welcomeLead": "Um navegador privado com IA na barra lateral.",
    "ob.f1Title": "💬 Conversar com a página",
    "ob.f1Body": "Pergunte sobre o que está a ler — a página segue com a sua pergunta.",
    "ob.f2Title": "🤖 Modo agente",
    "ob.f2Body": "Deixe a IA clicar, escrever e navegar por si, com a sua aprovação.",
    "ob.f3Title": "🧠 Gateway Hermes",
    "ob.f3Body": "Respostas em streaming e uma linha temporal das ferramentas usadas.",
    "ob.next": "Seguinte",
    "ob.back": "Anterior",
    "ob.skip": "Saltar configuração",
    "ob.providerTitle": "Escolha o fornecedor de IA",
    "ob.lmstudio": "LM Studio",
    "ob.lmstudioDesc": "Corre neste computador. Sem conta, sem nuvem.",
    "ob.anthropic": "Anthropic",
    "ob.anthropicDesc": "Modelos Claude com a sua própria chave.",
    "ob.hermes": "Hermes",
    "ob.hermesDesc": "Um gateway Hermes: respostas em streaming e ferramentas em direto.",
    "ob.detect": "Detetar LM Studio",
    "ob.testConnection": "Testar ligação",
    "ob.endpoint": "Endpoint da API",
    "ob.finishTitle": "Está tudo pronto",
    "ob.finish": "Começar a navegar",
    "ob.finishLead": "Pode alterar tudo mais tarde nas Definições.",
    "ob.complete": "Configuração concluída",
    "ob.detectPending": "A procurar o LM Studio neste computador…",
    "ob.detectUnavailable": "A deteção automática não está disponível nesta versão. Introduza o endpoint e o modelo manualmente.",
    "ob.detectUnreachable": "Não foi possível contactar o LM Studio em http://127.0.0.1:1234. Abra o LM Studio, carregue um modelo e ligue o servidor local (Developer → Start Server).",
    "ob.detectFoundOne": "✓ Encontrado 1 modelo no LM Studio.",
    "ob.detectFoundMany": "✓ Encontrados {n} modelos no LM Studio.",
    "ob.detectNoModel": "O LM Studio está a correr mas não há modelo carregado. Carregue um modelo e detete novamente.",
    "ob.connecting": "A testar o gateway Hermes…",
    "ob.urlNeeded": "✗ Introduza primeiro o URL base do gateway.",
    "ob.urlNeededHint": "Normalmente é http://127.0.0.1:8642/v1",
    "ob.testUnavailable": "✗ O teste de ligação não está disponível nesta versão.",
    "ob.testUnavailableHint": "A aplicação precisa da ponte hermes-connect-test do preload.",
    "ob.connected": "✓ Ligado",
    "ob.connectFailed": "Não foi possível ligar ao gateway.",
    "privacy.cleared": "Dados de navegação limpos",
    "privacy.unavailable": "Esta funcionalidade não está disponível nesta versão.",
  },
};

let currentLang: Lang = "en";

function isLang(value: unknown): value is Lang {
  return value === "en" || value === "pt";
}

function t(key: string): string {
  const table = I18N[currentLang] || I18N.en;
  return table[key] ?? I18N.en[key] ?? key;
}

// Approval outcomes reported by the main process (it owns all dialogs now).
const APPROVAL_ERROR_LABELS: Record<string, string> = {
  user_denied: "denied by user",
  user_cancelled: "cancelled by user",
  approval_timeout: "approval timed out",
};

/**
 * Extract an approval-related error code from a tool result, if any.
 * Returns null for successes and for non-approval failures.
 */
function approvalErrorCode(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const record = result as { ok?: unknown; error?: unknown };
  if (record.ok !== false) return null;
  const error = record.error;
  const code =
    error && typeof error === "object"
      ? (error as { code?: unknown }).code
      : error;
  if (
    typeof code === "string" &&
    Object.prototype.hasOwnProperty.call(APPROVAL_ERROR_LABELS, code)
  ) {
    return code;
  }
  return null;
}

// Frontend system prompt sent on Hermes calls only. Hermes layers this on top of
// its own prompt, so the agent keeps its tools.
function hermesSystemPrompt(agentMode: boolean, autoApprove = false): string {
  const base = `You are Hermes, running inside the user's AI Browser app on their laptop - not in a terminal. The user is chatting with you in the browser's side panel, and every tool call you make is shown live in that chat.

The user's real browser tabs are controlled by your mcp__user_browser__* tools (19). They act on the active tab unless you pass tabId; every page tool accepts an optional tabId.
- mcp__user_browser__tabs {"op": "list"|"new"|"select"|"close", "tabId"?, "url"?} - list/open/select/close tabs (each tab has its own snapshot refs)
- mcp__user_browser__navigate {"url"} - go to a URL in the tab
- mcp__user_browser__search {"query"} - web search in the tab
- mcp__user_browser__read_page {} - ALL visible text of the page (headings, paragraphs, links, inputs). Use this first; if text is not in read_page it is not on the page.
- mcp__user_browser__snapshot {} - numbered refs (e1, e2, ...) for interactive elements; call before clicking/typing by ref
- mcp__user_browser__click {"ref"|"selector"|"text"}
- mcp__user_browser__type {"ref"|"selector", "text", "clear"?, "submit"?}
- mcp__user_browser__hover {"ref"|"selector"|"text"}
- mcp__user_browser__press_key {"key"}
- mcp__user_browser__scroll {"direction"?: "up"|"down"|"top"|"bottom"|"intoView", "ref"|"selector"?, "amount"?}
- mcp__user_browser__wait_for {"text"?, "textGone"?, "selector"?, "urlContains"?, "timeoutMs"?}
- mcp__user_browser__highlight {"ref"|"selector"}
- mcp__user_browser__select_option {"ref"|"selector", "value"}
- mcp__user_browser__find {"text"?, "selector"?} - search visible text or CSS matches
- mcp__user_browser__screenshot {"ref"?} - saves a PNG and returns its path
- mcp__user_browser__console {"clear"?, "limit"?} / mcp__user_browser__network {"filter"?, "limit"?}
- mcp__user_browser__upload_file {"ref", "path"} - attaches a local file
- mcp__user_browser__run_script {"script"} - runs JS in the page (the user approves it on screen)

These tools are deferred: load the ones you need once with tool_search / tool_describe, then invoke them with tool_call using the exact mcp__user_browser__* names. Page JS dialogs (alert/confirm/prompt) are auto-handled; file uploads and scripts always ask the user.
The user message may include a Context block with the open page title, URL and selected text - trust it as the page the user is looking at.

Act like a skilled human browsing the web, directly in the real tab in front of the user:
- Start from what is open: read_page or snapshot first, then decide.
- To do something: snapshot -> pick a ref (or selector / visible text) -> click or type -> wait_for or read_page to confirm -> next step. Re-snapshot after the page changes.
- Explore a site like a person would: check the nav, open promising links (use tabs for new tabs), scroll, open products/FAQs/contact, read prices and details, compare, note what matters.
- Be fast: batch independent tool calls in the same turn, do not re-read the page after an obvious success, avoid loops and unnecessary screenshots (prefer read_page / find). Keep text between tool calls to one short sentence, and make the final answer concise with concrete findings (names, prices, URLs) plus what you did.
- Never call mcp__user_browser__run_script or mcp__user_browser__upload_file unless the user explicitly asks for them: both stop and wait for the user to approve on screen. Everything else (navigate, tabs, read_page, snapshot, click, type, press_key, scroll, find, wait_for, select_option) is enough to browse any site.
- Stop as soon as the task is done: once you have the answer or the page is in the requested state, reply. No extra screenshots or confirmation steps.
- Never claim you cannot access or control the browser: these tools ARE the browser. Never emit fenced action blocks or [ACTION] tokens - your mcp__user_browser__* tools are the only action path. Use your own web tools only for research outside the open tab.`;

  const approval = autoApprove
    ? "Auto-Approve is ON: your navigate / click / type / tabs / scroll actions run instantly with no dialog."
    : "Auto-Approve is OFF: state-changing actions (navigate, click, type, ...) ask the user for approval on screen unless that site was already allowed.";

  if (!agentMode) {
    return `${base}

${approval}
Agent Mode is off: answer the user's question, and act on the browser when they ask you to.`;
  }

  return `${base}

${approval}
Agent Mode is on: drive the browser proactively, step after step, until the user's task is actually done in the browser. Check each step's result, recover from failures yourself, and stop only to report findings or when you need a decision or approval from the user.`;
}

class AIBrowser {
  private settings: AISettings;
  private messages: Message[] = [];
  private currentAbortController: AbortController | null = null;
  private isProcessing = false;
  private agentMode = false;
  private autoApprove = false;
  private currentPageContext: PageContext | null = null;
  private bookmarks: Bookmark[] = [];
  private agentRunId = 0;
  private agentStopped = false;
  private readonly MAX_AGENT_STEPS = 8;

  // Slice 4: streaming Hermes live bubble + saved conversation state
  private transcript: Message[] = [];
  private currentConversationId: string | null = null;
  private activeRequestId: string | null = null;
  private hermesRequestCounter = 0;
  private hermesChunkListenerBound = false;
  private liveAssistantEl: HTMLElement | null = null;
  private liveAssistantTextEl: HTMLElement | null = null;
  private liveAssistantText = "";

  // Slice 6: theme, sidebar layout, tab-drag and progress-bar state
  private theme: ThemeName = DEFAULT_THEME;
  private sidebarWidth = SIDEBAR_DEFAULT_WIDTH;
  private sidebarCollapsed = false;
  private draggedTabId: string | null = null;
  private draggedTabIndex: number | null = null;
  private urlPulseTimer: number | null = null;
  private navProgressTimer: number | null = null;

  // Slice 7: live agent activity, thinking block and folded turn extras
  private liveAgentCardEl: HTMLElement | null = null;
  private liveAgentListEl: HTMLElement | null = null;
  private liveAgentRows = new Map<string, AgentActivityRow>();
  private liveReasoningWrapEl: HTMLElement | null = null;
  private liveReasoningTextEl: HTMLElement | null = null;
  private liveReasoningText = "";
  private foldedExtras: TurnExtras | null = null;
  private messageMeta = new WeakMap<HTMLElement, Message>();
  private lastUserMessageText = "";

  // Slice 7: language, onboarding, downloads
  private lang: Lang = "en";
  private onboardingProvider: AISettings["provider"] | null = null;
  private onboardingStep = 0;
  private downloads: DownloadRecord[] = [];
  private downloadsSubscribed = false;

  constructor() {
    // Load settings from localStorage or use defaults
    this.settings = this.loadSettings();
    this.loadTheme();
    this.loadLanguage();
    this.loadBookmarks();
    this.loadAutoApprove();
    this.init();
  }

  private init() {
    this.setupSidebarLayout();
    this.setupThemeUI();
    this.setupEventListeners();
    this.setupNavigationHandlers();
    this.setupTabBar();
    this.setupHermesStreaming();
    this.setupConversationUI();
    this.setupActivityUI();
    this.setupRemoteControlUI();
    this.setupOnboardingUI();
    this.setupChatPolishUI();
    this.setupLanguageUI();
    this.setupPrivacyUI();
    this.setupUpdateBanner();
    this.toggleAutoApproveVisibility(); // Set initial visibility
    this.addSystemMessage("AI Browser initialized. Ready to assist!");
  }

  /**
   * Load settings from localStorage
   */
  private loadSettings(): AISettings {
    const defaults: AISettings = {
      provider: "lmstudio",
      apiEndpoint: "http://localhost:1234/v1/chat/completions",
      modelName: "local-model",
      hermesBaseUrl: "http://127.0.0.1:8642/v1",
      hermesModel: "hermes-agent",
      hermesProfile: "",
      temperature: 0.7,
      maxTokens: 512,
    };
    const saved = localStorage.getItem("ai-settings");
    if (saved) {
      try {
        return { ...defaults, ...JSON.parse(saved) };
      } catch {
        return defaults;
      }
    }
    return defaults;
  }

  /**
   * Save settings to localStorage
   */
  private saveSettings() {
    localStorage.setItem("ai-settings", JSON.stringify(this.settings));
  }

  /**
   * Setup all UI event listeners
   */
  private setupEventListeners() {
    // Navigation controls
    document.getElementById("back-btn")?.addEventListener("click", () => {
      window.electronAPI.navigation.navigateBack();
    });

    document.getElementById("forward-btn")?.addEventListener("click", () => {
      window.electronAPI.navigation.navigateForward();
    });

    document.getElementById("reload-btn")?.addEventListener("click", () => {
      window.electronAPI.navigation.reload();
    });

    const urlInput = document.getElementById("url-input") as HTMLInputElement;
    urlInput?.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        window.electronAPI.navigation.navigateTo(urlInput.value);
      }
    });

    // Quick action buttons
    document.getElementById("summarize-btn")?.addEventListener("click", () => {
      this.summarizePage();
    });

    document
      .getElementById("context-extract-btn")
      ?.addEventListener("click", () => {
        this.extractAndDisplayContext();
      });

    // Agent mode toggle
    const agentToggle = document.getElementById(
      "agent-mode-toggle"
    ) as HTMLInputElement;
    agentToggle?.addEventListener("change", (e) => {
      this.agentMode = (e.target as HTMLInputElement).checked;
      this.toggleAutoApproveVisibility();
      this.addSystemMessage(
        this.agentMode
          ? "🤖 Agent Mode enabled - AI can suggest multi-step actions"
          : "Agent Mode disabled"
      );
      // Disable auto-approve when agent mode is off
      if (!this.agentMode && this.autoApprove) {
        this.autoApprove = false;
        const autoToggle = document.getElementById(
          "auto-approve-toggle"
        ) as HTMLInputElement;
        if (autoToggle) autoToggle.checked = false;
      }
      if (!this.agentMode) {
        this.saveAutoApprove();
        this.syncAutoApproveToMain();
      }
    });

    // Auto-Approve toggle
    const autoApproveToggle = document.getElementById(
      "auto-approve-toggle"
    ) as HTMLInputElement;
    autoApproveToggle?.addEventListener("change", (e) => {
      this.autoApprove = (e.target as HTMLInputElement).checked;
      this.saveAutoApprove();
      this.syncAutoApproveToMain();
      this.addSystemMessage(
        this.autoApprove
          ? "⚡ Auto-Approve enabled! AI will execute actions independently. Use INTERRUPT button to stop."
          : "Auto-Approve disabled. AI will ask for confirmation before each action."
      );
    });

    // Chat controls
    document.getElementById("send-btn")?.addEventListener("click", () => {
      this.sendMessage();
    });

    const chatInput = document.getElementById(
      "chat-input"
    ) as HTMLTextAreaElement;
    chatInput?.addEventListener("keypress", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.sendMessage();
      }
    });

    document.getElementById("clear-chat-btn")?.addEventListener("click", () => {
      this.clearChat();
    });

    // Interrupt button
    document
      .getElementById("interrupt-button")
      ?.addEventListener("click", () => {
        this.interruptCurrentOperation();
      });

    // Tab switching
    document.querySelectorAll(".tab-button").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const tabName = target.getAttribute("data-tab");
        this.switchTab(tabName!);
      });
    });

    // Settings - Provider switcher
    document.getElementById("ai-provider")?.addEventListener("change", (e) => {
      const provider = (e.target as HTMLSelectElement).value as AISettings["provider"];
      this.settings.provider = provider;
      if (provider === "hermes" && this.settings.maxTokens === 512) {
        this.settings.maxTokens = 4096;
        const maxTokensInput = document.getElementById(
          "max-tokens"
        ) as HTMLInputElement | null;
        if (maxTokensInput) maxTokensInput.value = "4096";
      }
      this.saveSettings();
      this.toggleProviderSettings(provider);
    });

    document.getElementById("api-endpoint")?.addEventListener("change", (e) => {
      this.settings.apiEndpoint = (e.target as HTMLInputElement).value;
      this.saveSettings();
    });

    document.getElementById("model-name")?.addEventListener("change", (e) => {
      this.settings.modelName = (e.target as HTMLInputElement).value;
      this.saveSettings();
    });

    document
      .getElementById("anthropic-api-key")
      ?.addEventListener("change", (e) => {
        this.settings.anthropicApiKey = (e.target as HTMLInputElement).value;
        this.saveSettings();
      });

    document
      .getElementById("anthropic-model")
      ?.addEventListener("change", (e) => {
        this.settings.anthropicModel = (e.target as HTMLSelectElement).value;
        this.saveSettings();
      });

    document
      .getElementById("hermes-base-url")
      ?.addEventListener("change", (e) => {
        this.settings.hermesBaseUrl = (e.target as HTMLInputElement).value.trim();
        this.saveSettings();
      });

    document.getElementById("hermes-model")?.addEventListener("change", (e) => {
      this.settings.hermesModel = (e.target as HTMLInputElement).value.trim();
      this.saveSettings();
    });

    document
      .getElementById("hermes-profile")
      ?.addEventListener("change", (e) => {
        this.settings.hermesProfile = (
          e.target as HTMLInputElement
        ).value.trim();
        this.saveSettings();
      });

    document
      .getElementById("hermes-api-key")
      ?.addEventListener("change", (e) => {
        const input = e.target as HTMLInputElement;
        this.saveHermesKey((input.value || "").trim(), input);
      });

    document.getElementById("temperature")?.addEventListener("change", (e) => {
      this.settings.temperature = parseFloat(
        (e.target as HTMLInputElement).value
      );
      this.saveSettings();
    });

    document.getElementById("max-tokens")?.addEventListener("change", (e) => {
      this.settings.maxTokens = parseInt((e.target as HTMLInputElement).value);
      this.saveSettings();
    });

    document
      .getElementById("ad-blocker-toggle")
      ?.addEventListener("change", async (e) => {
        const enabled = (e.target as HTMLInputElement).checked;
        await window.electronAPI.adBlocker.setEnabled(enabled);
        this.addSystemMessage(`Ad Blocker ${enabled ? "enabled" : "disabled"}`);
      });

    document
      .getElementById("test-connection-btn")
      ?.addEventListener("click", () => {
        this.testConnection();
      });

    // Tools
    document.getElementById("read-file-btn")?.addEventListener("click", () => {
      this.readFile();
    });

    document.getElementById("write-file-btn")?.addEventListener("click", () => {
      this.writeFile();
    });

    document
      .getElementById("execute-script-btn")
      ?.addEventListener("click", () => {
        this.executeScriptPrompt();
      });

    document
      .getElementById("execute-command-btn")
      ?.addEventListener("click", () => {
        this.executeCommand();
      });

    // Populate settings UI
    this.updateSettingsUI();

    // Theme toggle
    document.getElementById("theme-toggle")?.addEventListener("click", () => {
      this.toggleTheme();
    });

    // Bookmarks
    document.getElementById("bookmark-btn")?.addEventListener("click", () => {
      this.addBookmark();
    });
  }

  /**
   * Load auto-approve setting from localStorage
   */
  private loadAutoApprove() {
    const saved = localStorage.getItem("auto-approve");
    if (saved === "true") {
      this.autoApprove = true;
      const toggle = document.getElementById(
        "auto-approve-toggle"
      ) as HTMLInputElement;
      if (toggle) toggle.checked = true;
    }
    this.syncAutoApproveToMain();
  }

  /**
   * Save auto-approve setting to localStorage
   */
  private saveAutoApprove() {
    localStorage.setItem("auto-approve", this.autoApprove.toString());
  }

  /**
   * Mirror the Auto-Approve toggle into the main process so remote Hermes
   * agent actions (navigate/click/type/...) also run without a dialog while
   * it is on. Scripts and file uploads always ask.
   */
  private syncAutoApproveToMain() {
    const api = (window.electronAPI as any) || {};
    if (typeof api?.page?.setAutoApprove === "function") {
      void api.page.setAutoApprove(this.autoApprove === true).catch(() => {});
    }
  }

  /**
   * Show/hide auto-approve toggle based on agent mode
   */
  private toggleAutoApproveVisibility() {
    const container = document.getElementById("auto-approve-container");
    if (container) {
      container.style.display = this.agentMode ? "flex" : "none";
    }
  }

  /**
   * Load the saved theme (ai-theme) and apply it to <html data-theme>.
   */
  private loadTheme() {
    const saved = localStorage.getItem("ai-theme");
    this.applyTheme(isThemeName(saved) ? saved : DEFAULT_THEME, false);
  }

  private isLightTheme(theme: ThemeName): boolean {
    return LIGHT_THEMES.includes(theme);
  }

  /**
   * Apply one of the five themes; keeps #theme-select and the toggle icon in sync.
   */
  private applyTheme(theme: ThemeName, announce: boolean) {
    const next = isThemeName(theme) ? theme : DEFAULT_THEME;
    this.theme = next;
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("ai-theme", next);
    const select = document.getElementById(
      "theme-select"
    ) as HTMLSelectElement | null;
    if (select && select.value !== next) {
      select.value = next;
    }
    this.updateThemeIcon();
    if (announce) {
      showToast(`Theme: ${THEME_LABELS[next]}`, "success");
    }
  }

  /**
   * Cycle to the next theme from the sidebar theme button.
   */
  private toggleTheme() {
    const index = THEMES.indexOf(this.theme);
    const next = THEMES[(index + 1) % THEMES.length];
    this.applyTheme(next, true);
  }

  /**
   * Update theme toggle icon (sun for light themes, moon for dark ones).
   */
  private updateThemeIcon() {
    const themeBtn = document.getElementById("theme-toggle");
    if (themeBtn) {
      themeBtn.textContent = this.isLightTheme(this.theme) ? "☀️" : "🌙";
      themeBtn.title = `Theme: ${THEME_LABELS[this.theme]} (click to cycle)`;
    }
  }

  /**
   * Wire the Appearance card's #theme-select.
   */
  private setupThemeUI() {
    const select = document.getElementById(
      "theme-select"
    ) as HTMLSelectElement | null;
    select?.addEventListener("change", () => {
      const value = select.value;
      this.applyTheme(isThemeName(value) ? value : DEFAULT_THEME, true);
    });
  }

  /**
   * Resolve the layout bridge through unknown (preload may lag behind).
   */
  private layoutApi(): LayoutAPI | null {
    const api = window.electronAPI as unknown as
      | { layout?: LayoutAPI }
      | undefined;
    return api && api.layout && typeof api.layout.set === "function"
      ? api.layout
      : null;
  }

  private clampSidebarWidth(width: number): number {
    if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
    return Math.min(
      SIDEBAR_MAX_WIDTH,
      Math.max(SIDEBAR_MIN_WIDTH, Math.round(width))
    );
  }

  /**
   * Tell main the sidebar geometry so it can resize the WebContentsView.
   */
  private pushLayout(): void {
    const api = this.layoutApi();
    if (!api) return;
    try {
      const pending = api.set({
        sidebarWidth: this.sidebarWidth,
        sidebarCollapsed: this.sidebarCollapsed,
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error: unknown) =>
          console.error("[Layout] set failed:", error)
        );
      }
    } catch (error) {
      console.error("[Layout] set failed:", error);
    }
  }

  /**
   * Keep the CSS variables/classes and the #sidebar-toggle button in sync.
   */
  private applySidebarLayout(sync: boolean): void {
    document.documentElement.style.setProperty(
      "--sidebar-width",
      `${this.sidebarWidth}px`
    );
    document.body.classList.toggle("sidebar-collapsed", this.sidebarCollapsed);
    const toggle = document.getElementById("sidebar-toggle");
    if (toggle) {
      const label = this.sidebarCollapsed
        ? t("toolbar.sidebarShow")
        : t("toolbar.sidebarHide");
      toggle.textContent = this.sidebarCollapsed ? "◧" : "◨";
      toggle.title = label;
      toggle.setAttribute("aria-label", label);
      toggle.setAttribute("aria-expanded", this.sidebarCollapsed ? "false" : "true");
    }
    if (sync) this.pushLayout();
  }

  /**
   * Restore ai-sidebar-width / ai-sidebar-collapsed, wire the collapse button
   * and the drag handle, and sync the persisted width to main once.
   */
  private setupSidebarLayout(): void {
    const savedWidth = parseInt(
      localStorage.getItem("ai-sidebar-width") || "",
      10
    );
    this.sidebarWidth = this.clampSidebarWidth(
      Number.isFinite(savedWidth) ? savedWidth : SIDEBAR_DEFAULT_WIDTH
    );
    this.sidebarCollapsed =
      localStorage.getItem("ai-sidebar-collapsed") === "true";
    this.applySidebarLayout(true);

    document.getElementById("sidebar-toggle")?.addEventListener("click", () => {
      this.sidebarCollapsed = !this.sidebarCollapsed;
      localStorage.setItem(
        "ai-sidebar-collapsed",
        this.sidebarCollapsed ? "true" : "false"
      );
      this.applySidebarLayout(true);
    });

    const resizer = document.getElementById("sidebar-resizer");
    resizer?.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || this.sidebarCollapsed) return;
      event.preventDefault();
      this.startSidebarResize(event.clientX);
    });
    resizer?.addEventListener("dblclick", () => {
      this.setSidebarWidth(SIDEBAR_DEFAULT_WIDTH, false);
      this.persistSidebarWidth();
      this.pushLayout();
    });
  }

  private persistSidebarWidth(): void {
    localStorage.setItem("ai-sidebar-width", String(this.sidebarWidth));
  }

  private setSidebarWidth(width: number, sync: boolean): void {
    const next = this.clampSidebarWidth(width);
    this.sidebarWidth = next;
    document.documentElement.style.setProperty("--sidebar-width", `${next}px`);
    if (sync) this.pushLayout();
  }

  /**
   * Drag-resize the sidebar (it sits on the right, so dragging left widens it).
   * Every move syncs main so the native view never lags over the cursor.
   */
  private startSidebarResize(startX: number): void {
    const startWidth = this.sidebarWidth;
    document.body.classList.add("resizing");

    const onMove = (move: MouseEvent): void => {
      this.setSidebarWidth(startWidth + (startX - move.clientX), true);
    };
    const cleanup = (): void => {
      document.body.classList.remove("resizing");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      this.persistSidebarWidth();
      this.pushLayout();
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  }

  /**
   * Load bookmarks from localStorage
   */
  private loadBookmarks() {
    const saved = localStorage.getItem("bookmarks");
    if (saved) {
      this.bookmarks = JSON.parse(saved);
      this.updateBookmarksList();
    }
  }

  /**
   * Save bookmarks to localStorage
   */
  private saveBookmarks() {
    localStorage.setItem("bookmarks", JSON.stringify(this.bookmarks));
  }

  /**
   * Add current page to bookmarks
   */
  private async addBookmark() {
    if (!this.currentPageContext) {
      this.addSystemMessage("No page to bookmark");
      return;
    }

    const bookmark: Bookmark = {
      id: Date.now().toString(),
      title: this.currentPageContext.title,
      url: this.currentPageContext.url,
      timestamp: Date.now(),
    };

    this.bookmarks.unshift(bookmark);
    this.saveBookmarks();
    this.updateBookmarksList();
    this.addSystemMessage(`Bookmarked: ${bookmark.title}`);
    showToast("Bookmark saved", "success");
  }

  /**
   * Remove a bookmark
   */
  private removeBookmark(id: string) {
    this.bookmarks = this.bookmarks.filter((b) => b.id !== id);
    this.saveBookmarks();
    this.updateBookmarksList();
    showToast("Bookmark removed");
  }

  /**
   * Update bookmarks list UI (DOM APIs + themed classes only)
   */
  private updateBookmarksList() {
    const listContainer = document.getElementById("bookmarks-list");
    if (!listContainer) return;

    listContainer.textContent = "";

    if (this.bookmarks.length === 0) {
      const empty = document.createElement("p");
      empty.className = "bookmarks-empty";
      empty.textContent =
        "No bookmarks yet. Click ⭐ Bookmark to save the current page.";
      listContainer.appendChild(empty);
      return;
    }

    for (const bookmark of this.bookmarks) {
      const item = document.createElement("div");
      item.className = "bookmark-item";
      item.dataset.url = bookmark.url;
      item.dataset.id = bookmark.id;
      item.title = bookmark.url;

      const star = document.createElement("span");
      star.className = "bookmark-star";
      star.textContent = "⭐";
      item.appendChild(star);

      const textWrap = document.createElement("div");
      textWrap.className = "bookmark-info";

      const titleEl = document.createElement("div");
      titleEl.className = "bookmark-title";
      titleEl.textContent = bookmark.title;
      textWrap.appendChild(titleEl);

      const urlEl = document.createElement("div");
      urlEl.className = "bookmark-url";
      urlEl.textContent = bookmark.url;
      textWrap.appendChild(urlEl);

      item.appendChild(textWrap);

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "btn btn-secondary bookmark-delete";
      deleteBtn.textContent = "🗑️";
      deleteBtn.title = "Remove bookmark";
      deleteBtn.setAttribute("aria-label", "Remove bookmark");
      deleteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.removeBookmark(bookmark.id);
      });
      item.appendChild(deleteBtn);

      item.addEventListener("click", () => {
        window.electronAPI.navigation.navigateTo(bookmark.url);
      });

      listContainer.appendChild(item);
    }
  }

  /**
   * Setup navigation event handlers from main process
   */
  private setupNavigationHandlers() {
    window.electronAPI.navigation.onNavigated((data) => {
      const urlInput = document.getElementById("url-input") as HTMLInputElement;
      if (urlInput) {
        urlInput.value = data.url;
      }
    });

    window.electronAPI.navigation.onLoading((loading) => {
      const reloadBtn = document.getElementById("reload-btn");
      if (reloadBtn) {
        reloadBtn.textContent = loading ? "✕" : "↻";
      }
      this.setNavProgress(loading);
    });

    window.electronAPI.navigation.onPageInfoUpdated((info) => {
      this.currentPageContext = info;
    });

    // Slice 6: Ctrl/Cmd+L from main focuses + selects the URL bar (guarded).
    const navigation = window.electronAPI
      .navigation as unknown as NavigationExtrasAPI;
    if (navigation && typeof navigation.onFocusUrlBar === "function") {
      navigation.onFocusUrlBar(() => this.focusUrlBar());
    }
  }

  /**
   * Focus and select the URL bar with a short ring pulse.
   */
  private focusUrlBar(): void {
    const input = document.getElementById("url-input") as HTMLInputElement | null;
    if (!input) return;
    input.focus();
    input.select();
    input.classList.remove("pulse");
    void input.getBoundingClientRect();
    input.classList.add("pulse");
    if (this.urlPulseTimer !== null) {
      window.clearTimeout(this.urlPulseTimer);
    }
    this.urlPulseTimer = window.setTimeout(() => {
      input.classList.remove("pulse");
      this.urlPulseTimer = null;
    }, 650);
  }

  /**
   * Drive the thin #nav-progress loading bar from browser-loading events.
   */
  private setNavProgress(loading: boolean): void {
    const bar = document.getElementById("nav-progress");
    if (!bar) return;
    if (this.navProgressTimer !== null) {
      window.clearTimeout(this.navProgressTimer);
      this.navProgressTimer = null;
    }
    if (loading) {
      bar.classList.remove("done");
      bar.classList.add("active");
      bar.setAttribute("aria-hidden", "false");
      return;
    }
    bar.classList.remove("active");
    bar.classList.add("done");
    bar.setAttribute("aria-hidden", "true");
    this.navProgressTimer = window.setTimeout(() => {
      bar.classList.remove("done");
      this.navProgressTimer = null;
    }, 300);
  }

  /**
   * Resolve the tabs bridge (preload exposes window.electronAPI.tabs in slice 3).
   * Cast through unknown so this file compiles independently of preload.ts edits.
   */
  private tabsApi(): TabsAPI | null {
    const api = window.electronAPI as unknown as { tabs?: TabsAPI } | undefined;
    return api && api.tabs ? api.tabs : null;
  }

  /**
   * Wire the tab strip to the main-process tab manager: render on every
   * browser-tabs-updated push and load the current list once at startup.
   */
  private setupTabBar() {
    const api = this.tabsApi();
    if (!api) {
      console.warn("[Tabs] window.electronAPI.tabs is not available");
      return;
    }
    api.onUpdated((payload) => this.renderTabs(payload));
    api
      .list()
      .then((payload) => this.renderTabs(payload))
      .catch((error: any) => console.error("[Tabs] list failed:", error));
  }

  /**
   * Render one pill per tab plus the "+" new-tab button.
   * Built with DOM APIs only (textContent) — never innerHTML.
   * Slice 6: favicon + letter fallback, middle-click close, HTML5 drag reorder.
   */
  private renderTabs(payload: TabsPayload | null | undefined) {
    const container = document.getElementById("tab-bar");
    if (!container) return;
    const tabs =
      payload && Array.isArray(payload.tabs) ? payload.tabs : [];

    container.textContent = "";
    this.draggedTabId = null;
    this.draggedTabIndex = null;

    tabs.forEach((tab, index) => {
      if (!tab || typeof tab.id !== "string") return;

      const label = (tab.title || tab.url || "New Tab").trim() || "New Tab";
      const pill = document.createElement("div");
      pill.className = tab.active ? "tab-pill active" : "tab-pill";
      pill.title = tab.url ? `${label}\n${tab.url}` : label;
      pill.dataset.tabId = tab.id;
      pill.setAttribute("role", "tab");
      pill.setAttribute("aria-selected", tab.active ? "true" : "false");
      pill.tabIndex = 0;

      pill.appendChild(this.buildTabFavicon(tab, label));

      const labelEl = document.createElement("span");
      labelEl.className = "tab-title";
      labelEl.textContent = label;
      pill.appendChild(labelEl);

      // Slice 7: 💤 marker for tabs main has frozen (memory saver).
      if (tab.sleeping === true) {
        const sleepEl = document.createElement("span");
        sleepEl.className = "tab-sleeping";
        sleepEl.textContent = "💤";
        sleepEl.title = "Sleeping";
        pill.appendChild(sleepEl);
      }

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "tab-close";
      closeBtn.textContent = "×";
      closeBtn.title = "Close tab";
      closeBtn.setAttribute("aria-label", "Close tab");
      closeBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.runTabAction((api) => api.close(tab.id));
      });
      pill.appendChild(closeBtn);

      pill.addEventListener("click", () => {
        void this.runTabAction((api) => api.select(tab.id));
      });

      pill.addEventListener("keydown", (event) => {
        if (event.target !== pill) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void this.runTabAction((api) => api.select(tab.id));
        }
      });

      // Middle-click closes the tab.
      pill.addEventListener("auxclick", (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        void this.runTabAction((api) => api.close(tab.id));
      });

      // HTML5 drag reorder -> tabs.move(id, index)
      pill.draggable = true;
      pill.addEventListener("dragstart", (event) => {
        this.draggedTabId = tab.id;
        this.draggedTabIndex = index;
        pill.classList.add("dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", tab.id);
        }
      });
      pill.addEventListener("dragend", () => {
        pill.classList.remove("dragging");
        this.draggedTabId = null;
        this.draggedTabIndex = null;
        this.clearDropMarkers(container);
      });
      pill.addEventListener("dragover", (event) => {
        if (!this.draggedTabId || this.draggedTabId === tab.id) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const rect = pill.getBoundingClientRect();
        const after = event.clientX > rect.left + rect.width / 2;
        this.clearDropMarkers(container);
        pill.classList.add(after ? "drop-after" : "drop-before");
      });
      pill.addEventListener("dragleave", () => {
        pill.classList.remove("drop-before", "drop-after");
      });
      pill.addEventListener("drop", (event) => {
        event.preventDefault();
        const fromId =
          this.draggedTabId ||
          (event.dataTransfer ? event.dataTransfer.getData("text/plain") : "");
        const fromIndex = this.draggedTabIndex;
        const rect = pill.getBoundingClientRect();
        const after = event.clientX > rect.left + rect.width / 2;
        let targetIndex = after ? index + 1 : index;
        if (fromIndex !== null && fromIndex < targetIndex) targetIndex -= 1;
        targetIndex = Math.max(0, targetIndex);

        pill.classList.remove("dragging", "drop-before", "drop-after");
        this.clearDropMarkers(container);
        this.draggedTabId = null;
        this.draggedTabIndex = null;

        if (!fromId || fromId === tab.id) return;
        if (fromIndex !== null && targetIndex === fromIndex) return;
        void this.runTabAction((api) => {
          const move = api.move;
          if (typeof move !== "function") return Promise.resolve(null);
          return move(fromId, targetIndex);
        });
      });

      container.appendChild(pill);
    });

    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "tab-new";
    newBtn.textContent = "+";
    newBtn.title = "New tab";
    newBtn.setAttribute("aria-label", "New tab");
    newBtn.addEventListener("click", () => {
      void this.runTabAction((api) => api.create());
    });
    container.appendChild(newBtn);
  }

  private clearDropMarkers(container: HTMLElement): void {
    container
      .querySelectorAll(".tab-pill.drop-before, .tab-pill.drop-after")
      .forEach((el) => {
        el.classList.remove("drop-before", "drop-after");
      });
  }

  private isSafeFavicon(value: unknown): value is string {
    return (
      typeof value === "string" && /^(https?:|data:)/i.test(value.trim())
    );
  }

  private faviconHue(text: string): number {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) % 360;
    }
    return hash;
  }

  private tabFallbackLetter(title: string, url: string): string {
    const source = (title || url || "")
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .trim();
    const match = source.match(/[A-Za-z0-9]/);
    return match ? match[0].toUpperCase() : "•";
  }

  /**
   * Build the 16px tab favicon: <img> when main sent a safe favicon URL,
   * otherwise (and on load error) a colored dot with the first letter.
   */
  private buildTabFavicon(tab: TabInfo, label: string): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "tab-favicon";

    const fallback = document.createElement("span");
    fallback.className = "tab-favicon-fallback";
    fallback.textContent = this.tabFallbackLetter(label, tab.url || "");
    fallback.style.background = `hsl(${this.faviconHue(
      label || tab.id || "tab"
    )} 62% 50%)`;
    wrap.appendChild(fallback);

    const favicon = tab.favicon;
    if (this.isSafeFavicon(favicon)) {
      const img = document.createElement("img");
      img.className = "tab-favicon-img";
      img.width = 16;
      img.height = 16;
      img.alt = "";
      img.draggable = false;
      img.referrerPolicy = "no-referrer";
      fallback.style.display = "none";
      img.addEventListener("error", () => {
        img.remove();
        fallback.style.display = "inline-flex";
      });
      img.src = favicon.trim();
      wrap.appendChild(img);
    }

    return wrap;
  }

  /**
   * Run a tabs IPC call; main pushes browser-tabs-updated too, but re-render
   * from the returned payload so the strip updates even if a push is missed.
   */
  private async runTabAction(
    fn: (api: TabsAPI) => Promise<unknown>
  ): Promise<void> {
    const api = this.tabsApi();
    if (!api) return;
    try {
      const payload = await fn(api);
      if (
        payload &&
        typeof payload === "object" &&
        Array.isArray((payload as TabsPayload).tabs)
      ) {
        this.renderTabs(payload as TabsPayload);
      }
    } catch (error: any) {
      console.error("[Tabs] action failed:", error);
      this.addSystemMessage(`Tabs: ${error?.message || "action failed"}`);
    }
  }

  /**
   * Switch between sidebar tabs
   */
  private switchTab(tabName: string) {
    // Update tab buttons
    document.querySelectorAll(".tab-button").forEach((btn) => {
      btn.classList.remove("active");
      if (btn.getAttribute("data-tab") === tabName) {
        btn.classList.add("active");
      }
    });

    // Update tab content - hide all tabs
    document.querySelectorAll(".tab-content").forEach((content) => {
      (content as HTMLElement).style.display = "none";
    });

    // Show selected tab with flex display to maintain layout
    const activeTab = document.getElementById(`${tabName}-tab`);
    if (activeTab) {
      activeTab.style.display = "flex";

      // Force scroll position update for chat tab
      if (tabName === "chat") {
        const chatMessages = document.getElementById("chat-messages");
        if (chatMessages) {
          setTimeout(() => {
            chatMessages.scrollTop = chatMessages.scrollHeight;
          }, 50);
        }
      }

      // Slice 5: refresh remote status when Settings opens; never leave a
      // rotated token sitting in the DOM once the user leaves Settings.
      if (tabName === "settings") {
        void this.refreshRemoteStatus();
        void this.refreshDownloads();
      } else {
        this.clearRemoteToken();
      }
    }
  }

  /**
   * Save the Hermes API key in the main process (never in localStorage)
   */
  private async saveHermesKey(key: string, input: HTMLInputElement) {
    try {
      const result = await window.electronAPI.hermes.setKey(key);
      input.value = "";
      const status = await window.electronAPI.hermes.keyStatus();
      if (key.length > 0) {
        if (!status.configured) {
          this.addSystemMessage("Key not saved");
        } else if (result && result.encrypted === false) {
          this.addSystemMessage(
            "Key saved (OS encryption unavailable — stored in a 0600 file under the app's user data)"
          );
        } else {
          this.addSystemMessage("Key saved");
        }
      } else {
        this.addSystemMessage("Key cleared");
      }
    } catch (error: any) {
      console.error("[Hermes] Failed to save key:", error);
      this.addSystemMessage(`Failed to save Hermes key: ${error.message}`);
    }
  }

  /**
   * Toggle provider settings visibility
   */
  private toggleProviderSettings(provider: AISettings["provider"]) {
    const panels: Record<string, string> = {
      lmstudio: "lmstudio-settings",
      anthropic: "anthropic-settings",
      hermes: "hermes-settings",
    };

    for (const [name, id] of Object.entries(panels)) {
      const element = document.getElementById(id);
      if (element) {
        element.style.display = name === provider ? "block" : "none";
      }
    }
  }

  /**
   * Update settings UI with current values
   */
  private updateSettingsUI() {
    (document.getElementById("ai-provider") as HTMLSelectElement).value =
      this.settings.provider;
    (document.getElementById("api-endpoint") as HTMLInputElement).value =
      this.settings.apiEndpoint;
    (document.getElementById("model-name") as HTMLInputElement).value =
      this.settings.modelName;

    if (this.settings.anthropicApiKey) {
      (document.getElementById("anthropic-api-key") as HTMLInputElement).value =
        this.settings.anthropicApiKey;
    }
    if (this.settings.anthropicModel) {
      (document.getElementById("anthropic-model") as HTMLSelectElement).value =
        this.settings.anthropicModel;
    }

    const hermesBaseUrl = document.getElementById(
      "hermes-base-url"
    ) as HTMLInputElement | null;
    if (hermesBaseUrl) {
      hermesBaseUrl.value =
        this.settings.hermesBaseUrl || "http://127.0.0.1:8642/v1";
    }
    const hermesModel = document.getElementById(
      "hermes-model"
    ) as HTMLInputElement | null;
    if (hermesModel) {
      hermesModel.value = this.settings.hermesModel || "hermes-agent";
    }
    const hermesProfile = document.getElementById(
      "hermes-profile"
    ) as HTMLInputElement | null;
    if (hermesProfile) {
      hermesProfile.value = this.settings.hermesProfile || "";
    }

    (document.getElementById("temperature") as HTMLInputElement).value =
      this.settings.temperature.toString();
    (document.getElementById("max-tokens") as HTMLInputElement).value =
      this.settings.maxTokens.toString();

    // Show correct provider settings
    this.toggleProviderSettings(this.settings.provider);
  }

  /**
   * Add a message to the chat UI.
   * Slice 7: assistant messages render safe markdown, every user/assistant
   * message gets hover actions, and a finished streamed turn folds its
   * thinking block + tool-call summary under the answer. Returns the element.
   */
  private addMessage(
    role: "user" | "assistant" | "system",
    content: string,
    context?: string
  ): HTMLElement | null {
    const messagesContainer = document.getElementById("chat-messages");
    if (!messagesContainer) return null;

    const messageDiv = document.createElement("div");
    messageDiv.className = `message ${role}`;
    messageDiv.dataset.role = role;

    // Add context badge if provided
    if (context) {
      const contextBadge = document.createElement("div");
      contextBadge.className = "context-badge";
      contextBadge.textContent = context;
      messageDiv.appendChild(contextBadge);
    }

    // Message content bubble
    const contentDiv = document.createElement("div");
    contentDiv.className = "message-content";
    if (role === "assistant") {
      contentDiv.classList.add("md");
      this.renderMarkdownInto(contentDiv, content);
      // Keep the raw markdown retrievable (Copy, tests) after rendering.
      messageDiv.dataset.rawContent = content;
    } else {
      contentDiv.textContent = content;
    }
    messageDiv.appendChild(contentDiv);

    // Folded thinking block + 🧰 tool-call summary from the streamed turn.
    if (role === "assistant") {
      const extras = this.buildExtrasElement();
      if (extras) messageDiv.appendChild(extras);
    }

    // Add timestamp (except for system messages)
    if (role !== "system") {
      const timestamp = document.createElement("div");
      timestamp.className = "message-time";
      timestamp.textContent = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      messageDiv.appendChild(timestamp);
      messageDiv.appendChild(
        this.buildMessageActions(role, content, messageDiv)
      );
    }

    messagesContainer.appendChild(messageDiv);
    this.updatePromptChips();

    // Smooth scroll to bottom with a slight delay for animation
    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
    return messageDiv;
  }

  /**
   * Add a system message
   */
  private addSystemMessage(content: string) {
    this.addMessage("system", content);
  }

  /**
   * Clear chat history
   */
  private clearChat() {
    this.messages = [];
    this.transcript = [];
    this.currentConversationId = null;
    this.clearLiveAssistant();
    this.resetLiveTurn();
    const messagesContainer = document.getElementById("chat-messages");
    if (messagesContainer) {
      messagesContainer.textContent = "";
    }
    this.updatePromptChips();
    this.addSystemMessage("Chat cleared");
  }

  /**
   * Resolve the Hermes bridge through unknown so this file compiles even when
   * preload.ts does not yet expose chatStream/onChunk/abort(requestId).
   */
  private hermesApi(): HermesStreamAPI | null {
    const api = window.electronAPI as unknown as
      | { hermes?: HermesStreamAPI }
      | undefined;
    return api && api.hermes ? api.hermes : null;
  }

  /**
   * Resolve the conversations bridge (slice 4, preload may lag behind).
   */
  private conversationsApi(): ConversationsAPI | null {
    const api = window.electronAPI as unknown as
      | { conversations?: ConversationsAPI }
      | undefined;
    return api && api.conversations ? api.conversations : null;
  }

  /**
   * Resolve the remote-control bridge (slice 5, preload may lag behind).
   */
  private remoteApi(): RemoteControlAPI | null {
    const api = window.electronAPI as unknown as
      | { remote?: RemoteControlAPI }
      | undefined;
    return api && api.remote ? api.remote : null;
  }

  /**
   * Resolve the permission-rules bridge (slice 5, preload may lag behind).
   */
  private permissionsApi(): PermissionsAPI | null {
    const api = window.electronAPI as unknown as
      | { permissions?: PermissionsAPI }
      | undefined;
    return api && api.permissions ? api.permissions : null;
  }

  /**
   * Register exactly one hermes-chunk (and slice 7: tool/reasoning) listener
   * for the lifetime of the window.
   */
  private setupHermesStreaming() {
    if (this.hermesChunkListenerBound) return;
    const api = this.hermesApi();
    if (!api) {
      console.warn("[Hermes] window.electronAPI.hermes is not available");
      return;
    }
    if (typeof api.onChunk === "function") {
      api.onChunk((data) => this.handleHermesChunk(data));
    } else {
      console.warn("[Hermes] hermes.onChunk is not available");
    }
    // Slice 7: live tool-call timeline + thinking deltas (guarded, optional).
    if (typeof api.onToolEvent === "function") {
      try {
        api.onToolEvent((data) => this.handleHermesToolEvent(data));
      } catch (error) {
        console.error("[Hermes] onToolEvent subscribe failed:", error);
      }
    }
    if (typeof api.onReasoning === "function") {
      try {
        api.onReasoning((data) => this.handleHermesReasoning(data));
      } catch (error) {
        console.error("[Hermes] onReasoning subscribe failed:", error);
      }
    }
    this.hermesChunkListenerBound = true;
  }

  /**
   * Append one streamed delta to the live assistant bubble (only for the
   * request that is currently active).
   */
  private handleHermesChunk(data: HermesChunkPayload) {
    if (!data || typeof data.requestId !== "string") return;
    if (!this.activeRequestId || data.requestId !== this.activeRequestId) {
      return;
    }
    if (typeof data.delta !== "string" || data.delta.length === 0) return;

    const container = this.ensureLiveAssistantBubble();
    if (!container || !this.liveAssistantTextEl) return;

    this.liveAssistantText += data.delta;
    this.liveAssistantTextEl.textContent = this.liveAssistantText;
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }

  /**
   * Insert one of the live-turn elements (thinking block, agent card, answer
   * bubble) in a stable order: thinking < agent activity < streaming bubble.
   */
  private insertLiveElement(el: HTMLElement, rank: number): void {
    const container = document.getElementById("chat-messages");
    if (!container) return;
    const order: Array<[HTMLElement | null, number]> = [
      [this.liveReasoningWrapEl, 0],
      [this.liveAgentCardEl, 1],
      [this.liveAssistantEl, 2],
    ];
    for (const [node, nodeRank] of order) {
      if (!node || node === el || nodeRank <= rank) continue;
      if (node.parentElement === container) {
        container.insertBefore(el, node);
        return;
      }
    }
    container.appendChild(el);
  }

  /**
   * Slice 7: one gateway tool-progress frame → a row in the live Agent
   * activity card (keyed by toolCallId; spinner while running, ✓ when done).
   */
  private handleHermesToolEvent(data: HermesToolEventPayload) {
    if (!data || typeof data.requestId !== "string") return;
    if (!this.activeRequestId || data.requestId !== this.activeRequestId) {
      return;
    }
    const tool =
      typeof data.tool === "string" && data.tool.trim() ? data.tool.trim() : "tool";
    const toolCallId =
      typeof data.toolCallId === "string" && data.toolCallId.trim()
        ? data.toolCallId.trim()
        : "";
    const key = toolCallId || `row-${this.liveAgentRows.size}`;
    const emoji =
      typeof data.emoji === "string" && data.emoji.trim()
        ? data.emoji.trim()
        : "🔧";
    const label =
      typeof data.label === "string" && data.label.trim()
        ? data.label.trim()
        : tool;
    const done = data.status === "completed";

    const card = this.ensureAgentCard();
    if (!card || !this.liveAgentListEl) return;

    let row = this.liveAgentRows.get(key);
    if (!row) {
      const rowEl = document.createElement("div");
      rowEl.className = "agent-row";
      rowEl.dataset.toolCallId = key;

      const emojiEl = document.createElement("span");
      emojiEl.className = "agent-row-emoji";
      emojiEl.textContent = emoji;
      rowEl.appendChild(emojiEl);

      const labelEl = document.createElement("span");
      labelEl.className = "agent-row-label";
      labelEl.textContent = label;
      rowEl.appendChild(labelEl);

      const statusEl = document.createElement("span");
      statusEl.className = "agent-row-status running";
      rowEl.appendChild(statusEl);
      this.paintAgentRowStatus(statusEl, false);

      this.liveAgentListEl.appendChild(rowEl);
      row = { el: rowEl, labelEl, statusEl, emoji, label, done: false };
      this.liveAgentRows.set(key, row);
    } else if (label && label !== row.label) {
      row.label = label;
      row.labelEl.textContent = label;
    }

    if (done && !row.done) {
      row.done = true;
      row.el.classList.add("done");
      this.paintAgentRowStatus(row.statusEl, true);
    } else if (!done && row.done) {
      row.done = false;
      row.el.classList.remove("done");
      this.paintAgentRowStatus(row.statusEl, false);
    }

    const container = document.getElementById("chat-messages");
    if (container) {
      requestAnimationFrame(() => {
        container.scrollTop = container.scrollHeight;
      });
    }
  }

  private paintAgentRowStatus(statusEl: HTMLElement, done: boolean): void {
    statusEl.textContent = "";
    statusEl.classList.toggle("running", !done);
    statusEl.classList.toggle("done", done);
    if (done) {
      statusEl.textContent = "✓";
      return;
    }
    const spinner = document.createElement("span");
    spinner.className = "agent-spinner";
    spinner.setAttribute("aria-hidden", "true");
    statusEl.appendChild(spinner);
  }

  private ensureAgentCard(): HTMLElement | null {
    if (!document.getElementById("chat-messages")) return null;
    if (
      this.liveAgentCardEl &&
      this.liveAgentCardEl.parentElement ===
        document.getElementById("chat-messages")
    ) {
      return this.liveAgentCardEl;
    }
    const card = document.createElement("div");
    card.className = "agent-activity";
    card.setAttribute("role", "status");
    card.setAttribute("aria-live", "polite");

    const title = document.createElement("div");
    title.className = "agent-activity-title";
    title.textContent = "🤖 Agent activity";
    card.appendChild(title);

    const list = document.createElement("div");
    list.className = "agent-activity-list";
    card.appendChild(list);

    this.liveAgentCardEl = card;
    this.liveAgentListEl = list;
    this.liveAgentRows.clear();
    this.insertLiveElement(card, 1);
    return card;
  }

  private removeAgentCard(): void {
    if (this.liveAgentCardEl && this.liveAgentCardEl.parentNode) {
      this.liveAgentCardEl.parentNode.removeChild(this.liveAgentCardEl);
    }
    this.liveAgentCardEl = null;
    this.liveAgentListEl = null;
  }

  /**
   * Slice 7: reasoning_content deltas → compact, auto-collapsed ▸ Thinking
   * block above the answer (mono, muted). Text only, never innerHTML.
   */
  private handleHermesReasoning(data: HermesReasoningPayload) {
    if (!data || typeof data.requestId !== "string") return;
    if (!this.activeRequestId || data.requestId !== this.activeRequestId) {
      return;
    }
    if (typeof data.delta !== "string" || data.delta.length === 0) return;

    if (!this.ensureReasoningBlock()) return;
    if (!this.liveReasoningTextEl) return;
    this.liveReasoningText += data.delta;
    this.liveReasoningTextEl.textContent = this.liveReasoningText;
  }

  private ensureReasoningBlock(): boolean {
    const container = document.getElementById("chat-messages");
    if (!container) return false;
    if (
      this.liveReasoningWrapEl &&
      this.liveReasoningWrapEl.parentElement === container &&
      this.liveReasoningTextEl
    ) {
      return true;
    }
    const details = document.createElement("details");
    details.className = "thinking-block";

    const summary = document.createElement("summary");
    summary.className = "thinking-summary";
    summary.textContent = `▸ ${t("chat.thinking")}`;
    details.appendChild(summary);

    const body = document.createElement("pre");
    body.className = "thinking-text";
    details.appendChild(body);

    details.addEventListener("toggle", () => {
      summary.textContent = `${
        details.open ? "▾" : "▸"
      } ${t("chat.thinking")}`;
    });

    this.liveReasoningWrapEl = details;
    this.liveReasoningTextEl = body;
    this.liveReasoningText = "";
    this.insertLiveElement(details, 0);
    return true;
  }

  private removeLiveReasoning(): void {
    if (this.liveReasoningWrapEl && this.liveReasoningWrapEl.parentNode) {
      this.liveReasoningWrapEl.parentNode.removeChild(this.liveReasoningWrapEl);
    }
    this.liveReasoningWrapEl = null;
    this.liveReasoningTextEl = null;
    this.liveReasoningText = "";
  }

  /**
   * Slice 7: fold the live thinking block + agent activity card into pending
   * extras that the finished assistant message (or error card) renders as a
   * collapsed summary under the answer.
   */
  private foldLiveExtras(): void {
    const extras: TurnExtras = {};
    if (this.liveReasoningText.trim()) {
      extras.reasoning = this.liveReasoningText;
    }
    if (this.liveAgentRows.size > 0) {
      const tools: ToolCallSummary[] = [];
      this.liveAgentRows.forEach((row) => {
        tools.push({ emoji: row.emoji, label: row.label, done: row.done });
      });
      extras.tools = tools;
    }
    this.removeLiveReasoning();
    this.removeAgentCard();
    this.liveAgentRows.clear();
    this.foldedExtras =
      extras.reasoning || (extras.tools && extras.tools.length > 0)
        ? extras
        : null;
  }

  /**
   * Drop every live-turn element and any folded extras (new conversation,
   * clear chat, history load).
   */
  private resetLiveTurn(): void {
    this.removeLiveReasoning();
    this.removeAgentCard();
    this.liveAgentRows.clear();
    this.foldedExtras = null;
  }

  /**
   * Build the collapsed extras (▸ Thinking + 🧰 N tool calls) for a finished
   * message. Consumes this.foldedExtras.
   */
  private buildExtrasElement(): HTMLElement | null {
    const extras = this.foldedExtras;
    if (!extras) return null;
    this.foldedExtras = null;

    const wrap = document.createElement("div");
    wrap.className = "message-extras";
    let hasContent = false;

    if (extras.reasoning) {
      const details = document.createElement("details");
      details.className = "thinking-block folded";
      const summary = document.createElement("summary");
      summary.className = "thinking-summary";
      summary.textContent = `▸ ${t("chat.thinking")}`;
      details.appendChild(summary);
      const body = document.createElement("pre");
      body.className = "thinking-text";
      body.textContent = extras.reasoning;
      details.appendChild(body);
      details.addEventListener("toggle", () => {
        summary.textContent = `${
          details.open ? "▾" : "▸"
        } ${t("chat.thinking")}`;
      });
      wrap.appendChild(details);
      hasContent = true;
    }

    if (extras.tools && extras.tools.length > 0) {
      wrap.appendChild(this.buildToolSummary(extras.tools));
      hasContent = true;
    }

    return hasContent ? wrap : null;
  }

  /**
   * 🧰 N tool calls ▾ — click toggles the per-call detail rows.
   */
  private buildToolSummary(tools: ToolCallSummary[]): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "tool-summary";

    const count = tools.length;
    const labelFor = (open: boolean): string => {
      const noun = t("chat.toolCalls");
      return `🧰 ${count} ${noun} ${open ? "▴" : "▾"}`;
    };

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "tool-summary-toggle";
    toggle.textContent = labelFor(false);
    toggle.setAttribute("aria-expanded", "false");

    const list = document.createElement("div");
    list.className = "tool-summary-list";
    list.style.display = "none";

    for (const tool of tools) {
      const row = document.createElement("div");
      row.className = "tool-summary-row";

      const emojiEl = document.createElement("span");
      emojiEl.className = "tool-summary-emoji";
      emojiEl.textContent = tool.emoji;
      row.appendChild(emojiEl);

      const labelEl = document.createElement("span");
      labelEl.className = "tool-summary-label";
      labelEl.textContent = tool.label;
      row.appendChild(labelEl);

      const checkEl = document.createElement("span");
      checkEl.className = "tool-summary-check";
      checkEl.textContent = tool.done ? "✓" : "•";
      row.appendChild(checkEl);

      list.appendChild(row);
    }

    toggle.addEventListener("click", () => {
      const open = list.style.display === "none";
      list.style.display = open ? "block" : "none";
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.textContent = labelFor(open);
    });

    wrap.appendChild(toggle);
    wrap.appendChild(list);
    return wrap;
  }

  /**
   * Create the temporary streaming bubble on first delta. Returns the chat
   * container so the caller can keep it scrolled to the bottom.
   */
  private ensureLiveAssistantBubble(): HTMLElement | null {
    const container = document.getElementById("chat-messages");
    if (!container) return null;
    if (
      this.liveAssistantEl &&
      this.liveAssistantTextEl &&
      this.liveAssistantEl.parentElement === container
    ) {
      return container;
    }

    const messageDiv = document.createElement("div");
    messageDiv.className = "message assistant";

    const contentDiv = document.createElement("div");
    contentDiv.className = "message-content streaming";

    const textSpan = document.createElement("span");
    textSpan.className = "stream-text";
    contentDiv.appendChild(textSpan);

    const cursor = document.createElement("span");
    cursor.className = "stream-cursor";
    cursor.setAttribute("aria-hidden", "true");
    cursor.textContent = "▍";
    contentDiv.appendChild(cursor);

    messageDiv.appendChild(contentDiv);
    this.liveAssistantEl = messageDiv;
    this.liveAssistantTextEl = textSpan;
    this.liveAssistantText = "";
    this.insertLiveElement(messageDiv, 2);
    return container;
  }

  /**
   * Remove the temporary streaming bubble (before the final addMessage, or on
   * error/abort).
   */
  private clearLiveAssistant() {
    if (this.liveAssistantEl && this.liveAssistantEl.parentNode) {
      this.liveAssistantEl.parentNode.removeChild(this.liveAssistantEl);
    }
    this.liveAssistantEl = null;
    this.liveAssistantTextEl = null;
    this.liveAssistantText = "";
  }

  /**
   * Wire the saved-conversations controls in the chat tab header.
   */
  private setupConversationUI() {
    document.getElementById("chat-new-btn")?.addEventListener("click", () => {
      this.newConversation();
    });
    document
      .getElementById("chat-history-btn")
      ?.addEventListener("click", () => {
        void this.toggleHistoryPanel();
      });
  }

  /**
   * Reset the chat to a fresh, unsaved conversation ("New").
   */
  private newConversation() {
    if (this.isProcessing) return;
    this.messages = [];
    this.transcript = [];
    this.currentConversationId = null;
    this.clearLiveAssistant();
    this.resetLiveTurn();
    const messagesContainer = document.getElementById("chat-messages");
    if (messagesContainer) {
      messagesContainer.textContent = "";
    }
    this.hideHistoryPanel();
    this.updatePromptChips();
    this.addSystemMessage("Started a new conversation");
  }

  /**
   * Save the visible transcript after a completed assistant turn.
   */
  private async persistConversation(): Promise<void> {
    const api = this.conversationsApi();
    if (!api || typeof api.save !== "function") return;
    const firstUser = this.transcript.find((m) => m.role === "user");
    if (!firstUser) return;

    const title =
      firstUser.content.replace(/\s+/g, " ").trim().slice(0, 60) ||
      "Conversation";
    const messages = this.transcript
      .slice(-100)
      .map((m) => ({ role: m.role as string, content: m.content }));

    try {
      const saved = await api.save({
        id: this.currentConversationId ?? undefined,
        title,
        messages,
      });
      if (saved && typeof saved.id === "string" && saved.id) {
        this.currentConversationId = saved.id;
      }
    } catch (error: any) {
      console.error("[Conversations] save failed:", error);
    }
  }

  /**
   * Show or hide the saved-conversations list, refreshing it when opened.
   */
  private async toggleHistoryPanel(): Promise<void> {
    const panel = document.getElementById("history-panel");
    if (!panel) return;
    const isHidden = panel.style.display === "none" || !panel.style.display;
    if (!isHidden) {
      this.hideHistoryPanel();
      return;
    }
    panel.style.display = "block";
    await this.refreshHistoryList();
  }

  private hideHistoryPanel() {
    const panel = document.getElementById("history-panel");
    if (panel) panel.style.display = "none";
  }

  /**
   * Load saved conversation summaries from the main process and render them.
   */
  private async refreshHistoryList(): Promise<void> {
    const panel = document.getElementById("history-panel");
    if (!panel) return;
    const api = this.conversationsApi();
    if (!api || typeof api.list !== "function") {
      this.renderHistoryList([], "Saved conversations are unavailable.");
      return;
    }
    try {
      const result = await api.list();
      const conversations =
        result && Array.isArray(result.conversations)
          ? result.conversations
          : [];
      this.renderHistoryList(conversations);
    } catch (error: any) {
      console.error("[Conversations] list failed:", error);
      this.renderHistoryList([], "Could not load saved conversations.");
    }
  }

  /**
   * Build the history rows with DOM APIs only (textContent, never innerHTML).
   */
  private renderHistoryList(
    conversations: ConversationSummary[],
    emptyMessage?: string
  ) {
    const panel = document.getElementById("history-panel");
    if (!panel) return;
    panel.textContent = "";

    if (conversations.length === 0) {
      const empty = document.createElement("div");
      empty.className = "history-empty";
      empty.textContent = emptyMessage || "No saved conversations yet";
      panel.appendChild(empty);
      return;
    }

    for (const convo of conversations) {
      if (!convo || typeof convo.id !== "string") continue;

      const row = document.createElement("div");
      row.className = "history-item";
      row.dataset.id = convo.id;

      const info = document.createElement("div");
      info.className = "history-info";

      const titleEl = document.createElement("div");
      titleEl.className = "history-title";
      titleEl.textContent = convo.title || "Untitled conversation";
      info.appendChild(titleEl);

      const dateEl = document.createElement("div");
      dateEl.className = "history-date";
      let meta = this.formatHistoryDate(convo.updatedAt);
      if (typeof convo.messageCount === "number") {
        meta += `${meta ? " · " : ""}${convo.messageCount} msgs`;
      }
      dateEl.textContent = meta;
      info.appendChild(dateEl);
      row.appendChild(info);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "history-delete";
      delBtn.textContent = "×";
      delBtn.title = "Delete conversation";
      delBtn.setAttribute("aria-label", "Delete conversation");
      delBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.deleteConversation(convo.id);
      });
      row.appendChild(delBtn);

      row.addEventListener("click", () => {
        void this.loadConversation(convo.id);
      });

      panel.appendChild(row);
    }
  }

  private formatHistoryDate(value: string | number): string {
    if (value === undefined || value === null || value === "") return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  /**
   * Load one saved conversation into the chat (re-rendered via addMessage).
   */
  private async loadConversation(id: string): Promise<void> {
    if (this.isProcessing) return;
    const api = this.conversationsApi();
    if (!api || typeof api.get !== "function") return;
    try {
      const record = await api.get(id);
      if (!record || !Array.isArray(record.messages)) return;

      const messages: Message[] = [];
      for (const raw of record.messages) {
        if (!raw || typeof raw.content !== "string") continue;
        const role: Message["role"] =
          raw.role === "assistant"
            ? "assistant"
            : raw.role === "system"
            ? "system"
            : "user";
        messages.push({ role, content: raw.content });
      }

      this.messages = messages.map((m) => ({ ...m }));
      const transcript: Message[] = messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ ...m }));
      this.transcript = transcript;

      const messagesContainer = document.getElementById("chat-messages");
      if (messagesContainer) {
        messagesContainer.textContent = "";
      }
      this.clearLiveAssistant();
      this.resetLiveTurn();

      let transcriptIndex = 0;
      for (const message of messages) {
        const messageEl = this.addMessage(message.role, message.content);
        if (message.role !== "system") {
          this.bindMessageMeta(messageEl, transcript[transcriptIndex]);
          transcriptIndex += 1;
        }
      }
      this.updatePromptChips();
      if (messages.length === 0 && typeof record.title === "string") {
        this.addSystemMessage(`Loaded "${record.title}" (empty conversation)`);
      }

      this.currentConversationId = id;
      this.hideHistoryPanel();
    } catch (error: any) {
      console.error("[Conversations] load failed:", error);
      this.addSystemMessage(
        `Could not load conversation: ${error?.message || "unknown error"}`
      );
    }
  }

  /**
   * Delete a saved conversation, then refresh the history list.
   */
  private async deleteConversation(id: string): Promise<void> {
    const api = this.conversationsApi();
    if (!api || typeof api.remove !== "function") return;
    try {
      await api.remove(id);
      if (this.currentConversationId === id) {
        this.currentConversationId = null;
      }
      await this.refreshHistoryList();
    } catch (error: any) {
      console.error("[Conversations] delete failed:", error);
      this.addSystemMessage(
        `Could not delete conversation: ${error?.message || "unknown error"}`
      );
    }
  }

  /**
   * Wire the activity log button plus the modal's Refresh/Close controls.
   */
  private setupActivityUI() {
    const panel = document.getElementById("activity-panel");

    document.getElementById("activity-btn")?.addEventListener("click", () => {
      this.openActivityPanel();
    });

    document
      .getElementById("activity-refresh-btn")
      ?.addEventListener("click", () => {
        void this.refreshActivityLog();
        void this.refreshActivityRules();
      });

    document
      .getElementById("activity-close-btn")
      ?.addEventListener("click", () => {
        this.closeActivityPanel();
      });

    panel?.addEventListener("mousedown", (event) => {
      if (event.target === panel) this.closeActivityPanel();
    });
  }

  private openActivityPanel() {
    const panel = document.getElementById("activity-panel");
    if (!panel) return;
    panel.style.display = "flex";
    void this.refreshActivityLog();
    void this.refreshActivityRules();
  }

  private closeActivityPanel() {
    const panel = document.getElementById("activity-panel");
    if (!panel) return;
    panel.style.display = "none";
  }

  /**
   * Render the tail of the main-process audit log as plain monospace rows.
   */
  private async refreshActivityLog(): Promise<void> {
    const container = document.getElementById("activity-log");
    if (!container) return;
    container.textContent = "";

    try {
      const result = await window.electronAPI.page.auditTail();
      const lines =
        result && Array.isArray(result.lines)
          ? result.lines.filter((line): line is string => typeof line === "string")
          : [];

      if (lines.length === 0) {
        const empty = document.createElement("div");
        empty.className = "activity-line activity-empty";
        empty.textContent = "No activity yet";
        container.appendChild(empty);
        return;
      }

      for (const line of lines) {
        const row = document.createElement("div");
        row.className = "activity-line";
        row.textContent = line;
        container.appendChild(row);
      }
      container.scrollTop = container.scrollHeight;
    } catch (error: any) {
      console.error("[Activity] auditTail failed:", error);
      const row = document.createElement("div");
      row.className = "activity-line activity-empty";
      row.textContent = `Could not load activity: ${
        error?.message || "unknown error"
      }`;
      container.appendChild(row);
    }
  }

  /**
   * Slice 5: list persistent always-allow rules in the Activity panel.
   */
  private async refreshActivityRules(): Promise<void> {
    const container = document.getElementById("activity-rules");
    if (!container) return;
    container.textContent = "";

    const api = this.permissionsApi();
    if (!api || typeof api.list !== "function") {
      const empty = document.createElement("div");
      empty.className = "activity-rule-empty";
      empty.textContent = t("activity.rulesUnavailable");
      container.appendChild(empty);
      return;
    }

    try {
      const result = await api.list();
      const rules =
        result && Array.isArray(result.rules) ? result.rules : [];
      this.renderActivityRules(rules);
    } catch (error: any) {
      console.error("[Activity] permissions.list failed:", error);
      const empty = document.createElement("div");
      empty.className = "activity-rule-empty";
      empty.textContent = `Could not load allowed actions: ${
        error?.message || "unknown error"
      }`;
      container.appendChild(empty);
    }
  }

  /**
   * Render one row per rule (tool + host) with a Revoke button.
   */
  private renderActivityRules(rules: PermissionRule[]) {
    const container = document.getElementById("activity-rules");
    if (!container) return;
    container.textContent = "";

    const valid = rules.filter(
      (rule) => rule && typeof rule.key === "string" && rule.key
    );
    if (valid.length === 0) {
      const empty = document.createElement("div");
      empty.className = "activity-rule-empty";
      empty.textContent = t("activity.rulesEmpty");
      container.appendChild(empty);
      return;
    }

    for (const rule of valid) {
      const row = document.createElement("div");
      row.className = "activity-rule";

      const tool =
        typeof rule.tool === "string" && rule.tool ? rule.tool : rule.key;
      const host = typeof rule.host === "string" ? rule.host : "";
      const labelText = host ? `${tool} on ${host}` : tool;

      const label = document.createElement("span");
      label.textContent = labelText;
      row.appendChild(label);

      const revokeBtn = document.createElement("button");
      revokeBtn.type = "button";
      revokeBtn.className = "activity-rule-revoke";
      revokeBtn.textContent = t("activity.revoke");
      revokeBtn.title = `${t("activity.revoke")} ${labelText}`;
      revokeBtn.addEventListener("click", () => {
        void this.revokePermissionRule(rule.key);
      });
      row.appendChild(revokeBtn);

      container.appendChild(row);
    }
  }

  /**
   * Revoke one persistent rule, then reload the list.
   */
  private async revokePermissionRule(key: string): Promise<void> {
    const api = this.permissionsApi();
    if (!api || typeof api.revoke !== "function") return;
    try {
      const result = await api.revoke(key);
      if (result && result.ok === false) {
        this.addSystemMessage(t("activity.revokeFailed"));
        showToast(t("activity.revokeFailed"), "error");
      } else {
        this.addSystemMessage(t("activity.revoked"));
        showToast(t("activity.revoked"), "success");
      }
    } catch (error: any) {
      console.error("[Activity] permissions.revoke failed:", error);
      this.addSystemMessage(
        `Could not revoke allowed action: ${error?.message || "unknown error"}`
      );
      showToast("Could not revoke allowed action", "error");
    }
    await this.refreshActivityRules();
  }

  /**
   * Slice 5: wire the Settings "Remote control" card.
   */
  private setupRemoteControlUI() {
    document.getElementById("rc-enabled-btn")?.addEventListener("click", () => {
      void this.toggleRemoteControl("enabled");
    });
    document
      .getElementById("rc-readonly-btn")
      ?.addEventListener("click", () => {
        void this.toggleRemoteControl("readonly");
      });
    document.getElementById("rc-rotate-btn")?.addEventListener("click", () => {
      void this.rotateRemoteToken();
    });
    document
      .getElementById("rc-token-copy")
      ?.addEventListener("click", () => {
        void this.copyRemoteToken();
      });
    this.clearRemoteToken();
    void this.refreshRemoteStatus();
  }

  /**
   * Refresh the remote-control status line and button labels from main.
   */
  private async refreshRemoteStatus(): Promise<void> {
    const statusEl = document.getElementById("rc-status");
    const api = this.remoteApi();
    if (!api || typeof api.status !== "function") {
      if (statusEl) statusEl.textContent = "Remote control is unavailable.";
      return;
    }
    try {
      const status = await api.status();
      this.renderRemoteStatus(status);
    } catch (error: any) {
      console.error("[Remote] status failed:", error);
      if (statusEl) {
        statusEl.textContent = `Remote control unavailable: ${
          error?.message || "unknown error"
        }`;
      }
    }
  }

  /**
   * Paint the status line (enabled/read-only + address) and button labels.
   */
  private renderRemoteStatus(status: RemoteControlStatus | null) {
    const statusEl = document.getElementById("rc-status");
    const enabledBtn = document.getElementById(
      "rc-enabled-btn"
    ) as HTMLButtonElement | null;
    const readonlyBtn = document.getElementById(
      "rc-readonly-btn"
    ) as HTMLButtonElement | null;

    if (!status || typeof status !== "object") {
      if (statusEl) statusEl.textContent = "Remote control is unavailable.";
      return;
    }

    const host =
      typeof status.host === "string" && status.host
        ? status.host
        : "127.0.0.1";
    const port =
      typeof status.port === "number" && status.port > 0 ? status.port : 0;
    const address = port ? `${host}:${port}` : host;
    const enabled = status.enabled === true;
    const readonly = status.readonly === true;

    if (statusEl) {
      statusEl.textContent = `Remote control: ${
        enabled ? "enabled" : "disabled"
      } · ${address} · ${readonly ? "read-only" : "read-write"}`;
    }
    if (enabledBtn) {
      enabledBtn.textContent = enabled
        ? "Disable remote control"
        : "Enable remote control";
    }
    if (readonlyBtn) {
      readonlyBtn.textContent = readonly ? "Read-only: ON" : "Read-only: off";
    }
  }

  /**
   * Toggle the listener (enabled) or the read-only gate at runtime.
   */
  private async toggleRemoteControl(
    field: "enabled" | "readonly"
  ): Promise<void> {
    const statusEl = document.getElementById("rc-status");
    const api = this.remoteApi();
    if (!api || typeof api.setConfig !== "function") {
      if (statusEl) statusEl.textContent = "Remote control is unavailable.";
      return;
    }
    try {
      const current = await api.status();
      const config: RemoteControlConfig = {};
      if (field === "enabled") {
        config.enabled = !(current && current.enabled === true);
      } else {
        config.readonly = !(current && current.readonly === true);
      }
      const updated = await api.setConfig(config);
      if (
        updated &&
        typeof updated === "object" &&
        typeof updated.enabled === "boolean"
      ) {
        this.renderRemoteStatus(updated);
      } else {
        await this.refreshRemoteStatus();
      }
    } catch (error: any) {
      console.error("[Remote] setConfig failed:", error);
      if (statusEl) {
        statusEl.textContent = `Remote control error: ${
          error?.message || "unknown error"
        }`;
      }
    }
  }

  /**
   * Rotate the remote token; the new value is shown once in #rc-token-input.
   */
  private async rotateRemoteToken(): Promise<void> {
    const statusEl = document.getElementById("rc-status");
    const api = this.remoteApi();
    if (!api || typeof api.rotateToken !== "function") {
      if (statusEl) statusEl.textContent = "Remote control is unavailable.";
      return;
    }
    try {
      const result = await api.rotateToken();
      const token =
        result && typeof result.token === "string" ? result.token : "";
      if (!token) {
        this.addSystemMessage("Token rotation returned no token");
        return;
      }
      this.showRemoteToken(token);
      this.addSystemMessage(
        "Remote token rotated — copy it now; it will not be shown again."
      );
    } catch (error: any) {
      console.error("[Remote] rotateToken failed:", error);
      if (statusEl) {
        statusEl.textContent = `Could not rotate token: ${
          error?.message || "unknown error"
        }`;
      }
    }
  }

  private showRemoteToken(token: string) {
    const row = document.getElementById("rc-token-row");
    const input = document.getElementById(
      "rc-token-input"
    ) as HTMLInputElement | null;
    if (input) input.value = token;
    if (row) row.style.display = "block";
    if (input) {
      input.focus();
      input.select();
    }
  }

  /**
   * Drop the displayed token (leaving Settings or before a fresh rotation).
   */
  private clearRemoteToken() {
    const row = document.getElementById("rc-token-row");
    const input = document.getElementById(
      "rc-token-input"
    ) as HTMLInputElement | null;
    if (input) input.value = "";
    if (row) row.style.display = "none";
  }

  private async copyRemoteToken(): Promise<void> {
    const input = document.getElementById(
      "rc-token-input"
    ) as HTMLInputElement | null;
    const token = input?.value || "";
    if (!token) return;

    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(token);
        copied = true;
      }
    } catch (error) {
      console.error("[Remote] clipboard write failed:", error);
    }
    if (!copied && input) {
      try {
        input.focus();
        input.select();
        copied = document.execCommand("copy");
      } catch (error) {
        console.error("[Remote] clipboard fallback failed:", error);
      }
    }

    const copyBtn = document.getElementById("rc-token-copy");
    if (copyBtn) copyBtn.textContent = copied ? "Copied" : "Copy failed";
    showToast(
      copied ? "Token copied to clipboard" : "Could not copy token",
      copied ? "success" : "error"
    );
    this.addSystemMessage(
      copied
        ? "Token copied to clipboard"
        : "Could not copy token — select it and copy manually"
    );
    setTimeout(() => {
      const btn = document.getElementById("rc-token-copy");
      if (btn) btn.textContent = "Copy";
    }, 2000);
  }

  // =====================================================================
  // Slice 7: safe markdown rendering for assistant messages (DOM only —
  // text nodes escape everything; no innerHTML, links are https-only)
  // =====================================================================
  private renderMarkdownInto(target: HTMLElement, source: string): void {
    target.textContent = "";
    const text = (source || "").replace(/\r\n?/g, "\n");
    const fence = /```([^\n`]*)\n?([\s\S]*?)```/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fence.exec(text)) !== null) {
      if (match.index > lastIndex) {
        this.renderMarkdownBlocks(target, text.slice(lastIndex, match.index));
      }
      const lang = (match[1] || "").trim().split(/\s+/)[0] || "";
      const code = (match[2] || "").replace(/\n$/, "");
      target.appendChild(this.buildCodeBlock(lang, code));
      lastIndex = fence.lastIndex;
    }
    if (lastIndex < text.length) {
      this.renderMarkdownBlocks(target, text.slice(lastIndex));
    }
  }

  private buildCodeBlock(lang: string, code: string): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "md-code";

    const head = document.createElement("div");
    head.className = "md-code-head";

    const langEl = document.createElement("span");
    langEl.className = "md-code-lang";
    langEl.textContent = lang || "code";
    head.appendChild(langEl);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "md-copy-btn";
    copyBtn.textContent = t("chat.copy");
    copyBtn.addEventListener("click", () => {
      void this.copyText(code, copyBtn);
    });
    head.appendChild(copyBtn);
    wrap.appendChild(head);

    const pre = document.createElement("pre");
    pre.className = "md-code-body";
    const codeEl = document.createElement("code");
    codeEl.textContent = code;
    pre.appendChild(codeEl);
    wrap.appendChild(pre);
    return wrap;
  }

  private renderMarkdownBlocks(target: HTMLElement, chunk: string): void {
    const lines = chunk.split("\n");
    let i = 0;
    let paragraph: string[] = [];

    const flushParagraph = (): void => {
      if (paragraph.length === 0) return;
      const p = document.createElement("p");
      p.className = "md-p";
      this.renderInline(p, paragraph.join("\n"));
      target.appendChild(p);
      paragraph = [];
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        flushParagraph();
        i += 1;
        continue;
      }

      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        flushParagraph();
        const hr = document.createElement("hr");
        hr.className = "md-hr";
        target.appendChild(hr);
        i += 1;
        continue;
      }

      const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        flushParagraph();
        const depth = Math.min(6, Math.max(3, heading[1].length + 2));
        const el = document.createElement(`h${depth}`);
        el.className = `md-h md-h${depth}`;
        this.renderInline(el, heading[2].trim());
        target.appendChild(el);
        i += 1;
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        flushParagraph();
        const quote = document.createElement("blockquote");
        quote.className = "md-quote";
        const parts: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          parts.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        const p = document.createElement("p");
        p.className = "md-p";
        this.renderInline(p, parts.join("\n"));
        quote.appendChild(p);
        target.appendChild(quote);
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        flushParagraph();
        const list = document.createElement("ul");
        list.className = "md-list";
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const item = document.createElement("li");
          this.renderInline(item, lines[i].replace(/^\s*[-*+]\s+/, ""));
          list.appendChild(item);
          i += 1;
        }
        target.appendChild(list);
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        flushParagraph();
        const list = document.createElement("ol");
        list.className = "md-list";
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const item = document.createElement("li");
          this.renderInline(item, lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          list.appendChild(item);
          i += 1;
        }
        target.appendChild(list);
        continue;
      }

      paragraph.push(line);
      i += 1;
    }
    flushParagraph();
  }

  private renderInline(target: HTMLElement, text: string): void {
    const pattern =
      /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+)/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        target.appendChild(
          document.createTextNode(text.slice(lastIndex, match.index))
        );
      }
      if (match[1] !== undefined) {
        const code = document.createElement("code");
        code.className = "md-inline-code";
        code.textContent = match[1];
        target.appendChild(code);
      } else if (match[2] !== undefined || match[3] !== undefined) {
        const strong = document.createElement("strong");
        strong.textContent = match[2] ?? match[3] ?? "";
        target.appendChild(strong);
      } else if (match[4] !== undefined || match[5] !== undefined) {
        const em = document.createElement("em");
        em.textContent = match[4] ?? match[5] ?? "";
        target.appendChild(em);
      } else if (match[6] !== undefined && match[7] !== undefined) {
        target.appendChild(this.buildLink(match[7], match[6]));
      } else if (match[8] !== undefined) {
        let raw = match[8];
        let trailing = "";
        while (/[.,;:!?)]$/.test(raw) && raw.length > 0) {
          trailing = raw.slice(-1) + trailing;
          raw = raw.slice(0, -1);
        }
        if (/^https?:\/\//i.test(raw)) {
          target.appendChild(this.buildLink(raw, raw));
        } else {
          target.appendChild(document.createTextNode(raw));
        }
        if (trailing) target.appendChild(document.createTextNode(trailing));
      }
      lastIndex = pattern.lastIndex;
    }
    if (lastIndex < text.length) {
      target.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  /**
   * https-only anchor: clicks open the user's browser via open-external.
   */
  private buildLink(href: string, label: string): HTMLElement {
    const anchor = document.createElement("a");
    anchor.className = "md-link";
    anchor.textContent = label || href;
    const safeHref = /^https?:\/\//i.test(href.trim()) ? href.trim() : "";
    if (!safeHref) return anchor;
    anchor.href = safeHref;
    anchor.rel = "noopener noreferrer";
    anchor.target = "_blank";
    anchor.title = safeHref;
    anchor.addEventListener("click", (event) => {
      event.preventDefault();
      bridgeOpenExternal(safeHref);
    });
    return anchor;
  }

  // =====================================================================
  // Slice 7: clipboard copy, message actions (Copy / Regenerate / Delete)
  // =====================================================================
  private async copyText(
    text: string,
    button?: HTMLElement | null
  ): Promise<void> {
    let copied = false;
    try {
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (error) {
      console.error("[Copy] clipboard write failed:", error);
    }
    if (!copied) {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        copied = document.execCommand("copy");
      } catch (error) {
        console.error("[Copy] fallback failed:", error);
      }
      if (area.parentNode) area.parentNode.removeChild(area);
    }
    if (button) {
      const previous = button.textContent ?? "";
      button.textContent = copied ? "✓" : "✕";
      window.setTimeout(() => {
        button.textContent = previous;
      }, 1400);
    }
    showToast(
      copied ? t("chat.copied") : t("chat.copyFailed"),
      copied ? "success" : "error"
    );
  }

  private bindMessageMeta(el: HTMLElement | null, message: Message): void {
    if (!el) return;
    this.messageMeta.set(el, message);
  }

  private buildMessageActions(
    role: "user" | "assistant" | "system",
    content: string,
    messageEl: HTMLElement
  ): HTMLElement {
    const row = document.createElement("div");
    row.className = "message-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "message-action-btn";
    copyBtn.dataset.action = "copy";
    copyBtn.textContent = `📋 ${t("chat.copy")}`;
    copyBtn.title = t("chat.copy");
    copyBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.copyText(content);
    });
    row.appendChild(copyBtn);

    if (role === "assistant") {
      const regenBtn = document.createElement("button");
      regenBtn.type = "button";
      regenBtn.className = "message-action-btn";
      regenBtn.dataset.action = "regenerate";
      regenBtn.textContent = `🔄 ${t("chat.regenerate")}`;
      regenBtn.title = t("chat.regenerate");
      regenBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.sendMessage({ regenerateEl: messageEl });
      });
      row.appendChild(regenBtn);
    }

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "message-action-btn danger";
    deleteBtn.dataset.action = "delete";
    deleteBtn.textContent = `🗑 ${t("chat.delete")}`;
    deleteBtn.title = t("chat.delete");
    deleteBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      this.deleteMessageEl(messageEl);
    });
    row.appendChild(deleteBtn);

    return row;
  }

  /**
   * Delete one rendered message: drop it from the DOM and from the saved
   * transcript, then persist when this conversation is already saved.
   */
  private deleteMessageEl(el: HTMLElement): void {
    if (!el || el === this.liveAssistantEl) return;
    const meta = this.messageMeta.get(el);
    if (meta) {
      this.transcript = this.transcript.filter((m) => m !== meta);
    }
    if (el.parentNode) el.parentNode.removeChild(el);
    this.updatePromptChips();
    if (this.currentConversationId) {
      void this.persistConversation();
    }
  }

  // =====================================================================
  // Slice 7: prompt chips (empty state), help modal, keyboard shortcuts
  // =====================================================================
  private setupChatPolishUI(): void {
    this.setupPromptChips();
    this.setupHelpModal();
  }

  private setupPromptChips(): void {
    const container = document.getElementById("prompt-chips");
    if (!container) return;
    container.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      const chip = target ? (target.closest(".prompt-chip") as HTMLElement | null) : null;
      if (!chip) return;
      const prompt = (chip.textContent || chip.dataset.prompt || "").trim();
      if (!prompt) return;
      const input = document.getElementById("chat-input") as HTMLTextAreaElement | null;
      if (input) input.value = prompt;
      void this.sendMessage();
    });
    this.renderPromptChips();
  }

  private renderPromptChips(): void {
    const container = document.getElementById("prompt-chips");
    if (!container) return;
    container.textContent = "";
    const chips: Array<{ key: string; prompt: string }> = [
      { key: "chip.summarize", prompt: "Summarize this page" },
      { key: "chip.tab", prompt: "What's on this tab?" },
      { key: "chip.selection", prompt: "Explain my selection" },
      { key: "chip.tabs", prompt: "Compare open tabs" },
    ];
    for (const chip of chips) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "prompt-chip";
      btn.dataset.prompt = chip.prompt;
      btn.textContent = t(chip.key);
      container.appendChild(btn);
    }
    this.updatePromptChips();
  }

  private updatePromptChips(): void {
    const container = document.getElementById("prompt-chips");
    if (!container) return;
    const hasTurn = !!document.querySelector(
      "#chat-messages .message.user, #chat-messages .message.assistant"
    );
    container.style.display = hasTurn ? "none" : "flex";
  }

  private isTypingTarget(target: EventTarget | null): boolean {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (target instanceof HTMLElement && target.isContentEditable) return true;
    return !!target.closest("textarea, input, select, [contenteditable='true']");
  }

  private isHelpOpen(): boolean {
    const modal = document.getElementById("help-modal");
    return !!modal && modal.style.display !== "none";
  }

  private toggleHelpModal(open: boolean): void {
    const modal = document.getElementById("help-modal");
    if (!modal) return;
    modal.style.display = open ? "flex" : "none";
    if (open) {
      const close = document.getElementById("help-close-btn");
      if (close) close.focus();
    }
  }

  private setupHelpModal(): void {
    document.getElementById("help-btn")?.addEventListener("click", () => {
      this.toggleHelpModal(!this.isHelpOpen());
    });
    document.getElementById("help-close-btn")?.addEventListener("click", () => {
      this.toggleHelpModal(false);
    });
    const modal = document.getElementById("help-modal");
    modal?.addEventListener("mousedown", (event) => {
      if (event.target === modal) this.toggleHelpModal(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (this.isHelpOpen()) {
          this.toggleHelpModal(false);
          event.preventDefault();
          return;
        }
        const onboarding = document.getElementById("onboarding-overlay");
        if (onboarding && onboarding.style.display !== "none") {
          this.closeOnboarding(false);
          return;
        }
        if (this.isProcessing) this.interruptCurrentOperation();
        return;
      }
      if (event.key !== "?") return;
      const target = event.target as HTMLElement | null;
      if (this.isTypingTarget(target)) return;
      const onboarding = document.getElementById("onboarding-overlay");
      if (onboarding && onboarding.style.display !== "none") return;
      event.preventDefault();
      this.toggleHelpModal(true);
    });
  }

  // =====================================================================
  // Slice 7: EN/PT language (ai-lang, data-i18n map on load + switch)
  // =====================================================================
  private loadLanguage(): void {
    const saved = localStorage.getItem("ai-lang");
    if (isLang(saved)) {
      this.lang = saved;
    } else {
      const nav = (navigator.language || "en").toLowerCase();
      this.lang = nav.indexOf("pt") === 0 ? "pt" : "en";
    }
    currentLang = this.lang;
  }

  private setupLanguageUI(): void {
    const select = document.getElementById("lang-select") as HTMLSelectElement | null;
    if (select) {
      select.value = this.lang;
      select.addEventListener("change", () => {
        const value: string = select.value;
        const next: Lang = isLang(value) ? value : "en";
        this.setLanguage(next);
      });
    }
    this.applyLanguage();
  }

  private setLanguage(lang: Lang): void {
    this.lang = lang;
    currentLang = lang;
    localStorage.setItem("ai-lang", lang);
    this.applyLanguage();
    showToast(t("language.saved"), "success");
  }

  private applyLanguage(): void {
    document.documentElement.lang = this.lang === "pt" ? "pt" : "en";
    const table = I18N[this.lang] || I18N.en;
    const lookup = (key: string | null): string | null => {
      if (!key) return null;
      return table[key] ?? I18N.en[key] ?? null;
    };
    document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
      const value = lookup(el.getAttribute("data-i18n"));
      if (value !== null) el.textContent = value;
    });
    document.querySelectorAll<HTMLElement>("[data-i18n-placeholder]").forEach((el) => {
      const value = lookup(el.getAttribute("data-i18n-placeholder"));
      if (value !== null) el.setAttribute("placeholder", value);
    });
    document.querySelectorAll<HTMLElement>("[data-i18n-title]").forEach((el) => {
      const value = lookup(el.getAttribute("data-i18n-title"));
      if (value !== null) el.setAttribute("title", value);
    });
    document.querySelectorAll<HTMLElement>("[data-i18n-aria-label]").forEach((el) => {
      const value = lookup(el.getAttribute("data-i18n-aria-label"));
      if (value !== null) el.setAttribute("aria-label", value);
    });
    this.applySidebarLayout(false);
    this.renderPromptChips();
    this.renderDownloadsList();
  }

  // =====================================================================
  // Slice 7: update banner
  // =====================================================================
  private setupUpdateBanner(): void {
    const banner = document.getElementById("update-banner");
    if (!banner) return;
    document.getElementById("update-banner-link")?.addEventListener("click", () => {
      const url = banner.dataset.url || "";
      if (url) bridgeOpenExternal(url);
    });
    document.getElementById("update-banner-dismiss")?.addEventListener("click", () => {
      const latest = banner.dataset.latest || "";
      if (latest) localStorage.setItem("ai-update-dismissed", latest);
      banner.style.display = "none";
    });
    void this.checkForUpdates();
  }

  private async checkForUpdates(): Promise<void> {
    const banner = document.getElementById("update-banner");
    if (!banner) return;
    const result = await bridgeUpdateCheck();
    if (!result || result.available !== true) return;
    const latest = typeof result.latest === "string" ? result.latest.trim() : "";
    if (!latest) return;
    if (localStorage.getItem("ai-update-dismissed") === latest) return;
    const url = typeof result.url === "string" ? result.url.trim() : "";
    banner.dataset.url = url;
    banner.dataset.latest = latest;
    const link = document.getElementById("update-banner-link");
    if (link) {
      link.textContent = `v${latest.replace(/^v/i, "")} ${t("update.available")}`;
    }
    banner.style.display = "flex";
  }

  // =====================================================================
  // Slice 7: Privacy card (clear browsing data, downloads, tab sleep)
  // =====================================================================
  private setupPrivacyUI(): void {
    document
      .getElementById("clear-browsing-data-btn")
      ?.addEventListener("click", () => {
        void this.clearBrowsingData();
      });
    document
      .getElementById("downloads-clear-btn")
      ?.addEventListener("click", () => {
        bridgeDownloadsClear();
        this.downloads = [];
        this.renderDownloadsList();
      });

    const list = document.getElementById("downloads-list");
    list?.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      const btn = target
        ? (target.closest(".download-action") as HTMLElement | null)
        : null;
      if (!btn) return;
      const id = btn.dataset.id || "";
      const action = btn.dataset.action || "";
      if (!id) return;
      if (action === "open") {
        bridgeDownloadAction(["open", "downloadOpen", "download-open"], id);
      } else if (action === "cancel") {
        bridgeDownloadAction(["cancel", "downloadCancel", "download-cancel"], id);
      }
    });

    if (!this.downloadsSubscribed) {
      this.downloadsSubscribed = bridgeOnDownloadsUpdated((records) => {
        this.downloads = records;
        this.renderDownloadsList();
      });
    }
    void this.refreshDownloads();
    this.renderDownloadsList();

    const sleepSelect = document.getElementById(
      "tab-sleep-select"
    ) as HTMLSelectElement | null;
    if (sleepSelect) {
      const saved = parseInt(localStorage.getItem("ai-tab-sleep") || "0", 10);
      sleepSelect.value = String(Number.isFinite(saved) ? saved : 0);
      sleepSelect.addEventListener("change", () => {
        const minutes = parseInt(sleepSelect.value, 10);
        const safe = Number.isFinite(minutes) && minutes >= 0 ? minutes : 0;
        localStorage.setItem("ai-tab-sleep", String(safe));
        void bridgeTabSleepSet(safe);
      });
      // Ask main for its current value (it owns the real state).
      void bridgeTabSleepGet().then((result) => {
        const minutes = result && typeof result.minutes === "number"
          ? result.minutes
          : null;
        if (minutes === null || !Number.isFinite(minutes) || minutes < 0) return;
        localStorage.setItem("ai-tab-sleep", String(minutes));
        let known = false;
        for (let i = 0; i < sleepSelect.options.length; i += 1) {
          if (sleepSelect.options[i].value === String(minutes)) known = true;
        }
        if (known) sleepSelect.value = String(minutes);
      });
    }
  }

  private async refreshDownloads(): Promise<void> {
    const records = await bridgeDownloadsList();
    if (records === null) {
      this.renderDownloadsList();
      return;
    }
    this.downloads = records;
    this.renderDownloadsList();
  }

  private async clearBrowsingData(): Promise<void> {
    const btn = document.getElementById(
      "clear-browsing-data-btn"
    ) as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    const result = await bridgeClearBrowsingData("all");
    if (btn) btn.disabled = false;
    if (!result) {
      showToast(t("privacy.unavailable"), "error");
      return;
    }
    showToast(t("privacy.cleared"), "success");
    this.addSystemMessage(t("privacy.cleared"));
  }

  private renderDownloadsList(): void {
    const container = document.getElementById("downloads-list");
    if (!container) return;
    container.textContent = "";
    if (this.downloads.length === 0) {
      const empty = document.createElement("div");
      empty.className = "downloads-empty";
      empty.textContent = t("settings.downloadsEmpty");
      container.appendChild(empty);
      return;
    }
    for (const item of this.downloads) {
      const row = document.createElement("div");
      row.className = "download-item";
      row.dataset.id = item.id;

      const info = document.createElement("div");
      info.className = "download-info";

      const name = document.createElement("div");
      name.className = "download-name";
      name.textContent = item.filename;
      name.title = item.filename;
      info.appendChild(name);

      const meta = document.createElement("div");
      meta.className = "download-meta";
      meta.textContent = this.describeDownload(item);
      info.appendChild(meta);
      row.appendChild(info);

      if (item.state === "progressing") {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-secondary download-action";
        cancelBtn.dataset.id = item.id;
        cancelBtn.dataset.action = "cancel";
        cancelBtn.textContent = t("settings.downloadsCancel");
        row.appendChild(cancelBtn);
      } else if (item.state === "completed" && item.path) {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn btn-secondary download-action";
        openBtn.dataset.id = item.id;
        openBtn.dataset.action = "open";
        openBtn.textContent = t("settings.downloadsOpen");
        row.appendChild(openBtn);
      }

      container.appendChild(row);
    }
  }

  private describeDownload(item: DownloadRecord): string {
    const state = item.state || "";
    const stateLabel =
      state === "completed"
        ? "✓ Done"
        : state === "progressing"
        ? "Downloading…"
        : state === "cancelled"
        ? "Cancelled"
        : state === "interrupted"
        ? "Interrupted"
        : state || "Unknown";
    const parts = [stateLabel];
    const received =
      typeof item.receivedBytes === "number" ? item.receivedBytes : undefined;
    const total =
      typeof item.totalBytes === "number" && item.totalBytes > 0
        ? item.totalBytes
        : undefined;
    if (received !== undefined) {
      parts.push(
        total
          ? `${this.formatBytes(received)} / ${this.formatBytes(total)}`
          : this.formatBytes(received)
      );
    }
    return parts.join(" · ");
  }

  private formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  // =====================================================================
  // Slice 7: onboarding wizard + Hermes connect test
  // =====================================================================
  private setupOnboardingUI(): void {
    const themeSelect = document.getElementById(
      "ob-theme"
    ) as HTMLSelectElement | null;
    themeSelect?.addEventListener("change", () => {
      const value: string = themeSelect.value;
      this.applyTheme(
        isThemeName(value) ? value : DEFAULT_THEME,
        false
      );
    });

    document
      .querySelectorAll<HTMLElement>("#ob-provider-cards .ob-provider-card")
      .forEach((card) => {
        card.addEventListener("click", () => {
          const provider = card.dataset.provider;
          if (
            provider === "lmstudio" ||
            provider === "anthropic" ||
            provider === "hermes"
          ) {
            this.selectOnboardingProvider(provider);
          }
        });
      });

    document
      .getElementById("ob-lmstudio-detect")
      ?.addEventListener("click", () => {
        void this.detectLmStudio();
      });
    document.getElementById("ob-hermes-test")?.addEventListener("click", () => {
      void this.testHermesConnect("ob");
    });
    document.getElementById("hermes-connect-btn")?.addEventListener("click", () => {
      void this.testHermesConnect("settings");
    });
    document.getElementById("ob-next-1")?.addEventListener("click", () => {
      this.showOnboardingStep(1);
    });
    document.getElementById("ob-back-2")?.addEventListener("click", () => {
      this.showOnboardingStep(0);
    });
    document.getElementById("ob-next-2")?.addEventListener("click", () => {
      this.showOnboardingStep(2);
    });
    document.getElementById("ob-back-3")?.addEventListener("click", () => {
      this.showOnboardingStep(1);
    });
    document.getElementById("ob-finish-btn")?.addEventListener("click", () => {
      void this.finishOnboarding();
    });
    document.getElementById("ob-skip-btn")?.addEventListener("click", () => {
      localStorage.setItem("ai-onboarded", "1");
      this.closeOnboarding(false);
    });
    document.getElementById("run-setup-btn")?.addEventListener("click", () => {
      this.openOnboarding();
    });

    const overlay = document.getElementById("onboarding-overlay");
    overlay?.addEventListener("mousedown", (event) => {
      if (event.target === overlay) this.closeOnboarding(false);
    });

    if (localStorage.getItem("ai-onboarded") !== "1") {
      this.openOnboarding();
    }
  }

  private openOnboarding(): void {
    const overlay = document.getElementById("onboarding-overlay");
    if (!overlay) return;
    this.prefillOnboarding();
    overlay.style.display = "flex";
    this.showOnboardingStep(0);
  }

  private closeOnboarding(completed: boolean): void {
    const overlay = document.getElementById("onboarding-overlay");
    if (overlay) overlay.style.display = "none";
    if (completed) localStorage.setItem("ai-onboarded", "1");
  }

  private prefillOnboarding(): void {
    const themeSelect = document.getElementById(
      "ob-theme"
    ) as HTMLSelectElement | null;
    if (themeSelect) themeSelect.value = this.theme;

    const urlInput = document.getElementById(
      "ob-lmstudio-url"
    ) as HTMLInputElement | null;
    if (urlInput) {
      const savedEndpoint = this.settings.apiEndpoint || "";
      // The built-in default points at localhost; prefer 127.0.0.1 in the
      // wizard so LM Studio's IPv4-only server is always reached.
      const normalized =
        savedEndpoint === "http://localhost:1234/v1/chat/completions" ||
        !savedEndpoint
          ? "http://127.0.0.1:1234/v1/chat/completions"
          : savedEndpoint;
      urlInput.value = normalized;
    }
    const modelSelect = document.getElementById(
      "ob-lmstudio-model"
    ) as HTMLSelectElement | null;
    if (modelSelect) modelSelect.textContent = "";
    const modelGroup = document.getElementById("ob-lmstudio-model-group");
    if (modelGroup) modelGroup.style.display = "none";
    const lmStatus = document.getElementById("ob-lmstudio-status");
    if (lmStatus) lmStatus.style.display = "none";

    const anthropicKey = document.getElementById(
      "ob-anthropic-key"
    ) as HTMLInputElement | null;
    if (anthropicKey) anthropicKey.value = this.settings.anthropicApiKey || "";
    const anthropicModel = document.getElementById(
      "ob-anthropic-model"
    ) as HTMLInputElement | null;
    if (anthropicModel) {
      anthropicModel.value =
        this.settings.anthropicModel || "claude-3-5-sonnet-20241022";
    }

    const hermesUrl = document.getElementById(
      "ob-hermes-url"
    ) as HTMLInputElement | null;
    if (hermesUrl) {
      hermesUrl.value = this.settings.hermesBaseUrl || "http://127.0.0.1:8642/v1";
    }
    const hermesKey = document.getElementById(
      "ob-hermes-key"
    ) as HTMLInputElement | null;
    if (hermesKey) hermesKey.value = "";
    const hermesProfile = document.getElementById(
      "ob-hermes-profile"
    ) as HTMLInputElement | null;
    if (hermesProfile) hermesProfile.value = this.settings.hermesProfile || "";
    const hermesResult = document.getElementById("ob-hermes-result");
    if (hermesResult) hermesResult.style.display = "none";

    this.selectOnboardingProvider(this.settings.provider);
  }

  private selectOnboardingProvider(provider: AISettings["provider"]): void {
    this.onboardingProvider = provider;
    document
      .querySelectorAll<HTMLElement>("#ob-provider-cards .ob-provider-card")
      .forEach((card) => {
        const selected = card.dataset.provider === provider;
        card.classList.toggle("selected", selected);
        card.setAttribute("aria-pressed", selected ? "true" : "false");
      });
    const panels: Record<AISettings["provider"], string> = {
      lmstudio: "ob-lmstudio",
      anthropic: "ob-anthropic",
      hermes: "ob-hermes",
    };
    const keys: Array<AISettings["provider"]> = [
      "lmstudio",
      "anthropic",
      "hermes",
    ];
    keys.forEach((key) => {
      const panel = document.getElementById(panels[key]);
      if (panel) panel.style.display = key === provider ? "block" : "none";
    });
  }

  private showOnboardingStep(step: number): void {
    this.onboardingStep = Math.max(0, Math.min(2, step));
    for (let i = 0; i < 3; i += 1) {
      const panel = document.getElementById(`ob-step-${i + 1}`);
      if (panel) {
        panel.style.display = i === this.onboardingStep ? "block" : "none";
      }
    }
    document
      .querySelectorAll<HTMLElement>("#ob-dots .ob-dot")
      .forEach((dot, index) => {
        dot.classList.toggle("active", index === this.onboardingStep);
        dot.classList.toggle("done", index < this.onboardingStep);
      });
    if (this.onboardingStep === 2) this.renderOnboardingSummary();
  }

  private renderOnboardingSummary(): void {
    const el = document.getElementById("ob-summary");
    if (!el) return;
    const provider = this.onboardingProvider || this.settings.provider;
    let detail = "";
    if (provider === "lmstudio") {
      const urlInput = document.getElementById(
        "ob-lmstudio-url"
      ) as HTMLInputElement | null;
      const modelSelect = document.getElementById(
        "ob-lmstudio-model"
      ) as HTMLSelectElement | null;
      const url = (urlInput?.value || "").trim() || this.settings.apiEndpoint;
      const model =
        (modelSelect?.value || "").trim() || this.settings.modelName;
      detail = `LM Studio — ${model} @ ${url}`;
    } else if (provider === "anthropic") {
      const modelInput = document.getElementById(
        "ob-anthropic-model"
      ) as HTMLInputElement | null;
      const model =
        (modelInput?.value || "").trim() || "claude-3-5-sonnet-20241022";
      detail = `Anthropic — ${model}`;
    } else {
      const urlInput = document.getElementById(
        "ob-hermes-url"
      ) as HTMLInputElement | null;
      const profileInput = document.getElementById(
        "ob-hermes-profile"
      ) as HTMLInputElement | null;
      const url = (urlInput?.value || "").trim() || "http://127.0.0.1:8642/v1";
      const profile = (profileInput?.value || "").trim();
      detail = `Hermes — ${url}${profile ? ` (${profile})` : ""}`;
    }
    el.textContent = `${t("ob.finishLead")}\n${detail}`;
  }

  private async detectLmStudio(): Promise<void> {
    const status = document.getElementById("ob-lmstudio-status");
    const btn = document.getElementById(
      "ob-lmstudio-detect"
    ) as HTMLButtonElement | null;
    const paint = (state: "pending" | "ok" | "error", message: string): void => {
      if (!status) return;
      status.style.display = "block";
      status.dataset.state = state;
      status.textContent = message;
    };

    paint("pending", t("ob.detectPending"));
    if (btn) btn.disabled = true;
    const result = await bridgeLmStudioDetect();
    if (btn) btn.disabled = false;

    if (!result) {
      paint("error", t("ob.detectUnavailable"));
      return;
    }
    if (!result.reachable) {
      paint(
        "error",
        `${t("ob.detectUnreachable")}${
          result.error ? ` (${result.error})` : ""
        }`
      );
      return;
    }

    const models = Array.isArray(result.models)
      ? result.models.filter(
          (model): model is string => typeof model === "string" && model.length > 0
        )
      : [];
    const select = document.getElementById(
      "ob-lmstudio-model"
    ) as HTMLSelectElement | null;
    const group = document.getElementById("ob-lmstudio-model-group");
    if (models.length > 0 && select) {
      select.textContent = "";
      for (const model of models) {
        const option = document.createElement("option");
        option.value = model;
        option.textContent = model;
        select.appendChild(option);
      }
      if (group) group.style.display = "block";
      paint(
        "ok",
        models.length === 1
          ? t("ob.detectFoundOne")
          : t("ob.detectFoundMany").replace("{n}", String(models.length))
      );
    } else {
      if (group) group.style.display = "none";
      paint("error", t("ob.detectNoModel"));
    }

    const urlInput = document.getElementById(
      "ob-lmstudio-url"
    ) as HTMLInputElement | null;
    if (urlInput) {
      const current = urlInput.value.trim();
      const detectedBase =
        typeof result.baseUrl === "string" ? result.baseUrl.trim() : "";
      const isBuiltinDefault =
        !current ||
        current === "http://localhost:1234/v1/chat/completions" ||
        current === "http://127.0.0.1:1234/v1/chat/completions";
      if (detectedBase && /^https?:\/\//i.test(detectedBase) && isBuiltinDefault) {
        const trimmed = detectedBase.replace(/\/+$/, "");
        urlInput.value = /\/v1$/.test(trimmed)
          ? `${trimmed}/chat/completions`
          : `${trimmed}/v1/chat/completions`;
      } else if (!current) {
        urlInput.value = "http://127.0.0.1:1234/v1/chat/completions";
      }
    }
  }

  /**
   * Test a Hermes gateway from Settings (#hermes-connect-btn) or the wizard
   * (#ob-hermes-test) using the current field values.
   */
  private async testHermesConnect(target: "settings" | "ob"): Promise<void> {
    let baseUrl = "";
    let apiKey = "";
    let profile = "";
    let model = "";
    let resultEl: HTMLElement | null = null;
    let button: HTMLButtonElement | null = null;

    if (target === "ob") {
      baseUrl =
        (
          document.getElementById("ob-hermes-url") as HTMLInputElement | null
        )?.value.trim() || "";
      apiKey =
        (
          document.getElementById("ob-hermes-key") as HTMLInputElement | null
        )?.value.trim() || "";
      profile =
        (
          document.getElementById("ob-hermes-profile") as HTMLInputElement | null
        )?.value.trim() || "";
      resultEl = document.getElementById("ob-hermes-result");
      button = document.getElementById(
        "ob-hermes-test"
      ) as HTMLButtonElement | null;
    } else {
      baseUrl =
        (
          document.getElementById("hermes-base-url") as HTMLInputElement | null
        )?.value.trim() ||
        this.settings.hermesBaseUrl ||
        "";
      apiKey =
        (
          document.getElementById("hermes-api-key") as HTMLInputElement | null
        )?.value.trim() || "";
      profile =
        (
          document.getElementById("hermes-profile") as HTMLInputElement | null
        )?.value.trim() || "";
      model =
        (
          document.getElementById("hermes-model") as HTMLInputElement | null
        )?.value.trim() || "";
      resultEl = document.getElementById("hermes-connect-result");
      button = document.getElementById(
        "hermes-connect-btn"
      ) as HTMLButtonElement | null;
    }

    if (!resultEl) return;
    const paint = (
      state: "pending" | "ok" | "error",
      message: string,
      hint?: string
    ): void => {
      resultEl!.style.display = "block";
      resultEl!.dataset.state = state;
      resultEl!.textContent = "";
      const line = document.createElement("div");
      line.textContent = message;
      resultEl!.appendChild(line);
      if (hint) {
        const hintEl = document.createElement("small");
        hintEl.className = "connect-hint";
        hintEl.textContent = hint;
        resultEl!.appendChild(hintEl);
      }
    };

    if (!baseUrl) {
      paint("error", t("ob.urlNeeded"), t("ob.urlNeededHint"));
      return;
    }

    paint("pending", t("ob.connecting"));
    if (button) button.disabled = true;
    const args: HermesConnectArgs = { baseUrl };
    if (apiKey) args.apiKey = apiKey;
    if (profile) args.profile = profile;
    if (model) args.model = model;
    const result = await bridgeHermesConnectTest(args);
    if (button) button.disabled = false;

    if (!result) {
      paint("error", t("ob.testUnavailable"), t("ob.testUnavailableHint"));
      return;
    }
    if (result.ok) {
      const latency =
        typeof result.latencyMs === "number"
          ? `${Math.round(result.latencyMs)} ms`
          : "";
      const reply =
        typeof result.reply === "string" && result.reply.trim()
          ? ` — “${result.reply.trim().slice(0, 60)}”`
          : "";
      paint("ok", `${t("ob.connected")}${latency ? ` in ${latency}` : ""}${reply}`);
      return;
    }
    const err = result.error || {};
    paint(
      "error",
      `✗ ${err.message || t("ob.connectFailed")}`,
      err.hint || undefined
    );
  }

  private async finishOnboarding(): Promise<void> {
    const provider = this.onboardingProvider || this.settings.provider;
    this.settings.provider = provider;

    if (provider === "lmstudio") {
      const url = (
        document.getElementById("ob-lmstudio-url") as HTMLInputElement | null
      )?.value.trim();
      if (url) this.settings.apiEndpoint = url;
      const model = (
        document.getElementById("ob-lmstudio-model") as HTMLSelectElement | null
      )?.value.trim();
      if (model) this.settings.modelName = model;
      else if (!this.settings.modelName) this.settings.modelName = "local-model";
    } else if (provider === "anthropic") {
      const key = (
        document.getElementById("ob-anthropic-key") as HTMLInputElement | null
      )?.value.trim();
      if (key) this.settings.anthropicApiKey = key;
      const model = (
        document.getElementById("ob-anthropic-model") as HTMLInputElement | null
      )?.value.trim();
      if (model) this.settings.anthropicModel = model;
    } else if (provider === "hermes") {
      const url = (
        document.getElementById("ob-hermes-url") as HTMLInputElement | null
      )?.value.trim();
      if (url) this.settings.hermesBaseUrl = url;
      const profile = (
        document.getElementById("ob-hermes-profile") as HTMLInputElement | null
      )?.value.trim();
      this.settings.hermesProfile = profile || "";
      if (this.settings.maxTokens === 512) this.settings.maxTokens = 4096;
      const key = (
        document.getElementById("ob-hermes-key") as HTMLInputElement | null
      )?.value.trim();
      if (key) {
        try {
          await window.electronAPI.hermes.setKey(key);
        } catch (error) {
          console.error("[Onboarding] Failed to save Hermes key:", error);
          showToast("Could not save the Hermes key", "error");
        }
      }
    }

    this.saveSettings();
    this.updateSettingsUI();
    this.closeOnboarding(true);
    showToast(t("ob.complete"), "success");
  }

  /**
   * Get current page context
   */
  private async getPageContext(
    includeContent = true
  ): Promise<PageContext | null> {
    try {
      if (includeContent) {
        return await window.electronAPI.content.getPageContent();
      } else if (this.currentPageContext) {
        return this.currentPageContext;
      }
      return null;
    } catch (error) {
      console.error("Error getting page context:", error);
      return null;
    }
  }

  /**
   * Build context-aware prompt
   */
  private async buildContextPrompt(userMessage: string): Promise<string> {
    const useContext = (
      document.getElementById("use-context-checkbox") as HTMLInputElement
    )?.checked;
    const useSelection = (
      document.getElementById("use-selection-checkbox") as HTMLInputElement
    )?.checked;

    let prompt = userMessage;
    let contextParts: string[] = [];

    const autoContext = this.settings.provider === "hermes";
    if (useContext || autoContext) {
      const context = await this.getPageContext(false);
      if (context) {
        contextParts.push(`Current page: "${context.title}" (${context.url})`);
      }
    }

    if (useSelection) {
      const selectedText = await window.electronAPI.content.getSelectedText();
      if (selectedText && selectedText.trim()) {
        contextParts.push(
          `Selected text: "${selectedText.substring(0, 500)}${
            selectedText.length > 500 ? "..." : ""
          }"`
        );
      }
    }

    if (contextParts.length > 0) {
      prompt = `Context:\n${contextParts.join(
        "\n"
      )}\n\nUser query: ${userMessage}`;
    }

    // Add agent mode instructions (Hermes gets these in its system prompt)
    if (this.agentMode && this.settings.provider !== "hermes") {
      prompt += `\n\nAGENT MODE ACTIVE: to act on the browser, reply with a fenced action block containing one JSON action:
\`\`\`action
{"tool":"navigate","args":{"url":"https://example.com"}}
\`\`\`
Put one action object per block, or put a JSON array of action objects in one block. Tools and args:
- navigate {"url"}, search {"query"}, read_page {}, snapshot {}
- click {"ref"|"selector"|"text"}, type {"ref"|"selector","text","clear"?,"submit"?}, press_key {"key"}
- scroll {"direction"?,"ref"?,"selector"?,"amount"?}, wait_for {"text"?,"textGone"?,"selector"?,"urlContains"?,"timeoutMs"?}
- highlight {"ref"|"selector"}, select_option {"ref"|"selector","value"}, script {"script"}
- find {"text"?,"selector"?,"limit"?} (text search or CSS matches; selector matches get refs), screenshot {"ref"?} (saves a PNG; result returns its path)
- console {"clear"?,"limit"?} (recent page console messages), network {"filter"?,"limit"?} (recent page network requests)
- upload_file {"ref","path"} (absolute path to a local file; always asks the user)
- tabs {"op": "list"|"new"|"select"|"close", "tabId"?: "t1", "url"?: "..."} (list/new/select/close browser tabs)
Every page tool accepts an optional "tabId" (defaults to the active tab); refs (e1, e2, ...) are per tab and come from a snapshot call on that tab. Page JS dialogs (alert/confirm/prompt) are auto-handled and reported in the "dialogs" field of the next action result. Each action needs the user's approval unless auto-approve is on. After your actions run you receive the JSON results plus the current page URL and title, then you give the next step or the final answer.`;
    }

    return prompt;
  }

  /**
   * Send a message to the AI.
   * Slice 7: optional regenerate/retry modes re-send the last user question
   * without duplicating user turns, and failures render a friendly error card.
   */
  private async sendMessage(options?: {
    regenerateEl?: HTMLElement;
    retry?: boolean;
  }): Promise<void> {
    const chatInput = document.getElementById(
      "chat-input"
    ) as HTMLTextAreaElement;
    const isRegenerate = !!(options && options.regenerateEl);
    const isRetry = !isRegenerate && !!(options && options.retry);
    const isResend = isRegenerate || isRetry;

    let userMessage = "";
    if (isResend) {
      const lastUser = [...this.transcript]
        .reverse()
        .find((m) => m.role === "user");
      userMessage = (lastUser ? lastUser.content : this.lastUserMessageText).trim();
      if (!userMessage) {
        showToast(t("error.noRetry"), "info");
        return;
      }
    } else {
      userMessage = chatInput.value.trim();
    }

    if (!userMessage || this.isProcessing) return;

    let poppedUserTurn: Message | null = null;

    if (isRegenerate && options && options.regenerateEl) {
      const messageEl = options.regenerateEl;
      const meta = this.messageMeta.get(messageEl);
      if (meta && meta.role === "assistant") {
        this.transcript = this.transcript.filter((m) => m !== meta);
      }
      this.removeMessageElement(messageEl);
      this.dropTrailingAssistantMessage();
    } else if (isRetry) {
      const last = this.transcript[this.transcript.length - 1];
      if (last && last.role === "user" && last.content === userMessage) {
        poppedUserTurn = this.transcript.pop() ?? null;
      }
    } else {
      chatInput.value = "";
    }

    this.isProcessing = true;
    this.showInterruptButton();
    this.agentStopped = false;
    this.agentRunId++;
    const runId = this.agentRunId;

    if (!isResend) {
      // Build context-aware prompt
      const prompt = await this.buildContextPrompt(userMessage);
      // Add user message to UI
      const userEl = this.addMessage("user", userMessage);
      // Add message to conversation history
      this.messages.push({ role: "user", content: prompt });
      const userTurn: Message = { role: "user", content: userMessage };
      this.transcript.push(userTurn);
      this.bindMessageMeta(userEl, userTurn);
    } else {
      // Re-sending an existing question must keep exactly one user turn.
      if (poppedUserTurn) {
        this.transcript.push(poppedUserTurn);
      } else {
        const lastTurn = this.transcript[this.transcript.length - 1];
        if (!lastTurn || lastTurn.role !== "user") {
          const userTurn: Message = { role: "user", content: userMessage };
          this.transcript.push(userTurn);
          const bubble = document.querySelector(
            "#chat-messages .message.user:last-of-type"
          );
          if (bubble) this.bindMessageMeta(bubble as HTMLElement, userTurn);
        }
      }
      const lastApi = this.messages[this.messages.length - 1];
      if (!lastApi || lastApi.role !== "user") {
        const prompt = await this.buildContextPrompt(userMessage);
        this.messages.push({ role: "user", content: prompt });
      }
    }
    this.lastUserMessageText = userMessage;

    let completedAssistantTurn = false;

    try {
      // Call AI API
      const response = await this.callAI(this.messages);

      // Add assistant response to UI and history
      const assistantEl = this.addMessage("assistant", response);
      this.messages.push({ role: "assistant", content: response });
      const assistantTurn: Message = { role: "assistant", content: response };
      this.transcript.push(assistantTurn);
      this.bindMessageMeta(assistantEl, assistantTurn);
      completedAssistantTurn = true;

      // Agent mode: only non-Hermes providers use the local action-block loop;
      // Hermes acts through its native mcp__user_browser__* tools.
      if (this.agentMode && this.settings.provider !== "hermes") {
        await this.runAgentLoop(response, runId);
      }
    } catch (error: any) {
      console.error("[AI] Error:", error);

      if (error && error.name === "AbortError") {
        const systemEl = this.addMessage("system", "Request interrupted by user");
        this.attachFoldedExtrasTo(systemEl);
      } else {
        this.addErrorMessage(error);
      }
    } finally {
      this.isProcessing = false;
      this.hideInterruptButton();
      if (completedAssistantTurn && this.transcript.length > 0) {
        await this.persistConversation();
      }
    }
  }

  private removeMessageElement(el: HTMLElement): void {
    if (!el) return;
    if (el.parentNode) el.parentNode.removeChild(el);
  }

  /**
   * Drop a trailing assistant entry from the API history (regenerate).
   */
  private dropTrailingAssistantMessage(): void {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const role = this.messages[i].role;
      if (role === "assistant") {
        this.messages.splice(i, 1);
        return;
      }
      if (role === "user") return;
    }
  }

  private attachFoldedExtrasTo(el: HTMLElement | null): void {
    if (!el) return;
    const extras = this.buildExtrasElement();
    if (extras) el.appendChild(extras);
  }

  /**
   * Slice 7: inline friendly error card (icon, plain message, hint, Retry)
   * instead of a raw `Error: …` system line. Keeps .message/.message-content.
   */
  private addErrorMessage(error: unknown): void {
    const messagesContainer = document.getElementById("chat-messages");
    if (!messagesContainer) return;

    const info = friendlyError(error);

    const messageDiv = document.createElement("div");
    messageDiv.className = "message assistant error";
    messageDiv.dataset.role = "error";

    const contentDiv = document.createElement("div");
    contentDiv.className = "message-content error-content";
    contentDiv.setAttribute("role", "alert");

    const head = document.createElement("div");
    head.className = "error-card-head";
    const icon = document.createElement("span");
    icon.className = "error-card-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "⚠️";
    head.appendChild(icon);
    const title = document.createElement("span");
    title.className = "error-card-title";
    title.textContent = t("error.title");
    head.appendChild(title);
    contentDiv.appendChild(head);

    const messageEl = document.createElement("div");
    messageEl.className = "error-card-message";
    messageEl.textContent = info.message;
    contentDiv.appendChild(messageEl);

    if (info.hint) {
      const hintEl = document.createElement("div");
      hintEl.className = "error-card-hint";
      hintEl.textContent = info.hint;
      contentDiv.appendChild(hintEl);
    }

    const actions = document.createElement("div");
    actions.className = "error-card-actions";
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-secondary error-retry-btn";
    retryBtn.textContent = `↻ ${t("error.retry")}`;
    retryBtn.addEventListener("click", () => {
      this.removeMessageElement(messageDiv);
      void this.sendMessage({ retry: true });
    });
    actions.appendChild(retryBtn);
    contentDiv.appendChild(actions);

    messageDiv.appendChild(contentDiv);

    const extras = this.buildExtrasElement();
    if (extras) messageDiv.appendChild(extras);

    messagesContainer.appendChild(messageDiv);
    this.updatePromptChips();

    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
  }

  /**
   * Call the AI API (LM Studio, Anthropic or Hermes)
   */
  private async callAI(messages: Message[]): Promise<string> {
    this.currentAbortController = new AbortController();

    if (this.settings.provider === "anthropic") {
      return await this.callAnthropicAPI(messages);
    }
    if (this.settings.provider === "hermes") {
      return await this.callHermesAPI(messages);
    }
    return await this.callLMStudioAPI(messages);
  }

  /**
   * Call the Hermes gateway through the main process.
   * The renderer never fetches the gateway and never reads the API key.
   * Slice 4: streams via hermes-chat-stream; deltas land in a live bubble and
   * the final content is still returned for the single addMessage call.
   */
  private async callHermesAPI(messages: Message[]): Promise<string> {
    const payload = [
      { role: "system", content: hermesSystemPrompt(this.agentMode, this.autoApprove) },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const hermes = this.hermesApi();
    this.hermesRequestCounter += 1;
    const requestId = `h${Date.now()}-${this.hermesRequestCounter}`;
    this.activeRequestId = requestId;
    this.clearLiveAssistant();
    this.resetLiveTurn();

    try {
      const args: HermesChatArgs = {
        baseUrl: this.settings.hermesBaseUrl || "http://127.0.0.1:8642/v1",
        profile: this.settings.hermesProfile || "",
        model: this.settings.hermesModel || "hermes-agent",
        messages: payload,
        temperature: this.settings.temperature,
        maxTokens: this.settings.maxTokens,
      };

      const result =
        hermes && typeof hermes.chatStream === "function"
          ? await hermes.chatStream({ ...args, requestId })
          : await window.electronAPI.hermes.chat(args);

      if (result && result.iterationBudgetExhausted) {
        this.addSystemMessage(
          "Hermes hit its turn budget — the reply above is its wrap-up, not a full completion."
        );
      }

      return result?.content ?? "";
    } catch (error: any) {
      const raw = String(error?.message || error || "Hermes request failed");
      const message = raw.replace(
        /^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/,
        ""
      );
      if (
        /abort|interrupt/i.test(message) ||
        this.currentAbortController?.signal.aborted
      ) {
        const abortError = new Error("Request interrupted by user");
        abortError.name = "AbortError";
        throw abortError;
      }
      throw new Error(message);
    } finally {
      // Fold the live thinking block + agent activity card into the collapsed
      // summary that the finished answer (or error card) renders, then drop
      // the temporary streaming bubble before the final addMessage.
      this.foldLiveExtras();
      this.clearLiveAssistant();
      if (this.activeRequestId === requestId) {
        this.activeRequestId = null;
      }
    }
  }

  /**
   * Call LM Studio API (OpenAI-compatible)
   */
  private async callLMStudioAPI(messages: Message[]): Promise<string> {
    const response = await fetch(this.settings.apiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.settings.modelName,
        messages: messages,
        temperature: this.settings.temperature,
        max_tokens: this.settings.maxTokens,
      }),
      signal: this.currentAbortController!.signal,
    });

    if (!response.ok) {
      throw new Error(`API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();

    if (!data.choices || data.choices.length === 0) {
      throw new Error("No response from AI");
    }

    return data.choices[0].message.content;
  }

  /**
   * Call Anthropic API (Claude)
   */
  private async callAnthropicAPI(messages: Message[]): Promise<string> {
    if (!this.settings.anthropicApiKey) {
      throw new Error("Anthropic API key not configured");
    }

    const model = this.settings.anthropicModel || "claude-3-5-sonnet-20241022";

    // Convert messages to Anthropic format
    const anthropicMessages = messages.map((msg) => ({
      role: msg.role === "system" ? "user" : msg.role,
      content: msg.content,
    }));

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.settings.anthropicApiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: model,
        messages: anthropicMessages,
        max_tokens: this.settings.maxTokens,
        temperature: this.settings.temperature,
      }),
      signal: this.currentAbortController!.signal,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        `Anthropic API error: ${response.status} - ${
          errorData.error?.message || response.statusText
        }`
      );
    }

    const data = await response.json();

    if (!data.content || data.content.length === 0) {
      throw new Error("No response from Claude");
    }

    return data.content[0].text;
  }

  /**
   * Parse the actions a model reply asks for.
   * Primary protocol: fenced ```action blocks holding a JSON action object or a
   * JSON array of action objects. Legacy [ACTION:tool:data] tokens still parse
   * when they sit on their own line (greedy, so ] inside script or URL survives).
   */
  private parseActions(response: string): AgentAction[] {
    const actions: AgentAction[] = [];
    if (!response) return actions;

    const blockPattern = /```action[ \t]*\r?\n?([\s\S]*?)```/gi;
    let stripped = response;

    for (const match of response.matchAll(blockPattern)) {
      stripped = stripped.replace(match[0], "");
      const body = (match[1] || "").trim();
      if (!body) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        continue;
      }

      const candidates: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      for (const candidate of candidates) {
        const action = this.toAgentAction(candidate);
        if (action) actions.push(action);
      }
    }

    const legacyPattern = /^\[ACTION:([A-Za-z0-9_]+):(.+)\]\s*$/gm;
    for (const match of stripped.matchAll(legacyPattern)) {
      const action = this.legacyTokenToAction(match[1], match[2]);
      if (action) actions.push(action);
    }

    return actions;
  }

  /**
   * Normalize one parsed JSON value into an action (returns null if unusable)
   */
  private toAgentAction(candidate: unknown): AgentAction | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return null;
    }

    const record = candidate as Record<string, unknown>;
    const rawTool = record.tool ?? record.action ?? record.name;
    if (typeof rawTool !== "string" || !rawTool.trim()) return null;

    const rawArgs = record.args ?? record.arguments ?? record.input;
    let args: Record<string, unknown> = {};
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    }

    return { tool: rawTool.trim(), args };
  }

  /**
   * Convert a legacy [ACTION:tool:data] token into an action
   */
  private legacyTokenToAction(name: string, data: string): AgentAction | null {
    const tool = name.toLowerCase();
    switch (tool) {
      case "navigate":
        return { tool: "navigate", args: { url: data.trim() } };
      case "search":
        return { tool: "search", args: { query: data.trim() } };
      case "script":
        return { tool: "script", args: { script: data } };
      default: {
        try {
          const parsed: unknown = JSON.parse(data.trim());
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return { tool, args: parsed as Record<string, unknown> };
          }
        } catch {
          // not JSON args — drop the token
        }
        return null;
      }
    }
  }

  /**
   * One short line describing an action result for the chat pane
   */
  private describeActionResult(action: AgentAction, result: any): string {
    if (!result || typeof result !== "object") {
      return `✗ ${action.tool}: no result`;
    }

    if (result.ok === false) {
      const error = result.error;
      const code =
        error && typeof error === "object"
          ? (error as { code?: unknown }).code
          : error;
      const label =
        typeof code === "string" &&
        Object.prototype.hasOwnProperty.call(APPROVAL_ERROR_LABELS, code)
          ? APPROVAL_ERROR_LABELS[code]
          : "";
      const reason =
        label ||
        (error && typeof error === "object"
          ? (error as { code?: unknown; message?: unknown }).code ||
            (error as { message?: unknown }).message
          : error) ||
        "failed";
      return `✗ ${action.tool}: ${String(reason)}`;
    }

    const data = result.data || {};
    let detail = "";

    switch (action.tool.toLowerCase()) {
      case "navigate":
      case "search":
        detail = String(data.url || "");
        break;
      case "read_page":
        detail = String(data.title || `${String(data.content || "").length} chars`);
        break;
      case "snapshot":
        detail = `${Array.isArray(data.refs) ? data.refs.length : 0} refs`;
        break;
      case "click":
      case "hover":
      case "highlight":
        detail = String(data.clicked || "");
        break;
      case "type":
      case "select_option":
        detail = String(data.value ?? "").slice(0, 60);
        break;
      case "screenshot":
        detail = String(data.path || "");
        break;
      case "find": {
        const matches = Array.isArray(data.matches) ? data.matches : [];
        detail = `${matches.length} match${matches.length === 1 ? "" : "es"}`;
        break;
      }
      case "console": {
        const entries = Array.isArray(data.entries) ? data.entries : [];
        detail = `${entries.length} entr${entries.length === 1 ? "y" : "ies"}`;
        break;
      }
      case "network": {
        const entries = Array.isArray(data.entries) ? data.entries : [];
        detail = `${entries.length} request${entries.length === 1 ? "" : "s"}`;
        break;
      }
      case "upload_file":
        detail = String(data.path || data.name || data.ref || "uploaded");
        break;
      case "wait_for":
        detail =
          data.matched === false
            ? "timed out"
            : `matched in ${data.elapsedMs ?? 0} ms`;
        break;
      case "script":
        detail = String(JSON.stringify(data.result) || "").slice(0, 80);
        break;
      case "tabs": {
        const tabList = Array.isArray(data.tabs) ? data.tabs : [];
        detail = `${tabList.length} tab${tabList.length === 1 ? "" : "s"}`;
        if (typeof data.tabId === "string") detail += ` → ${data.tabId}`;
        break;
      }
      default:
        detail = String(data.url || data.title || "");
    }

    detail = detail.replace(/\s+/g, " ").trim();
    if (detail.length > 80) detail = `${detail.slice(0, 80)}...`;

    return detail ? `✓ ${action.tool} → ${detail}` : `✓ ${action.tool}`;
  }

  /**
   * Bounded agent loop: run the parsed actions, feed the JSON results back to
   * the model, and repeat until it stops asking for actions or the step budget
   * runs out. Interrupt stops it via agentStopped / agentRunId.
   */
  private async runAgentLoop(response: string, runId: number): Promise<void> {
    let currentResponse = response;

    for (let step = 0; step < this.MAX_AGENT_STEPS; step++) {
      if (this.agentStopped || runId !== this.agentRunId) return;

      const actions = this.parseActions(currentResponse);
      if (actions.length === 0) return;

      const results: Array<Record<string, unknown>> = [];

      for (const action of actions) {
        if (this.agentStopped || runId !== this.agentRunId) return;

        try {
          // Main owns every approval dialog and session allowlist; the renderer
          // only passes the Auto-Approve preference through.
          const result: any = await window.electronAPI.page.runAction(
            action.tool,
            action.args,
            { auto: this.autoApprove }
          );
          const record: Record<string, unknown> =
            result && typeof result === "object"
              ? (result as Record<string, unknown>)
              : {
                  ok: false,
                  error: { code: "internal", message: "No result from browser" },
                };
          if (typeof record.tool !== "string") record.tool = action.tool;
          const approvalCode = approvalErrorCode(record);
          if (approvalCode) {
            results.push({ tool: action.tool, ok: false, error: approvalCode });
          } else {
            results.push(record);
          }
          this.addSystemMessage(this.describeActionResult(action, record));
        } catch (error: any) {
          const message = error?.message || "action failed";
          console.error("[Agent] Action error:", error);
          results.push({ tool: action.tool, ok: false, error: message });
          this.addSystemMessage(`✗ ${action.tool}: ${message}`);
        }
      }

      if (this.agentStopped || runId !== this.agentRunId) return;

      let url = this.currentPageContext?.url ?? "";
      let title = this.currentPageContext?.title ?? "";
      for (const record of results) {
        const info = record as { url?: unknown; title?: unknown };
        if (typeof info.url === "string" && info.url) url = info.url;
        if (typeof info.title === "string" && info.title) title = info.title;
      }

      let resultsJson = JSON.stringify(results, null, 2);
      if (resultsJson.length > 6000) {
        resultsJson = `${resultsJson.slice(0, 6000)}\n... (truncated)`;
      }

      const followUp = [
        "Action results:",
        resultsJson,
        "",
        `Current page: "${title}" (${url})`,
        "",
        "Actions may require the user's approval on this machine; a denied, cancelled, or timed-out action comes back with ok:false and an error code. Do not retry a denied action — continue another way or ask the user.",
        "",
        "Continue the task. To run another step, reply with a fenced action block:",
        "```action",
        '{"tool":"snapshot","args":{}}',
        "```",
        "Otherwise give the final answer.",
      ].join("\n");

      this.messages.push({ role: "user", content: followUp });

      const nextResponse = await this.callAI(this.messages);
      if (this.agentStopped || runId !== this.agentRunId) return;

      const messageEl = this.addMessage("assistant", nextResponse);
      this.messages.push({ role: "assistant", content: nextResponse });
      const assistantTurn: Message = {
        role: "assistant",
        content: nextResponse,
      };
      this.transcript.push(assistantTurn);
      this.bindMessageMeta(messageEl, assistantTurn);
      currentResponse = nextResponse;
    }

    if (this.agentStopped || runId !== this.agentRunId) return;
    if (this.parseActions(currentResponse).length === 0) return;
    this.addSystemMessage("Agent stopped: step limit reached");
  }

  /**
   * Summarize the current page
   */
  private async summarizePage() {
    if (this.isProcessing) return;

    this.isProcessing = true;
    this.showInterruptButton();

    try {
      const pageData = await window.electronAPI.content.getPageContent();

      if (!pageData || !pageData.content) {
        this.addSystemMessage("No page content to summarize");
        return;
      }

      this.addSystemMessage(`Summarizing: ${pageData.title}`);

      const prompt = `Summarize the following webpage content concisely:\n\nTitle: ${pageData.title}\nURL: ${pageData.url}\n\nContent:\n${pageData.content}`;

      const response = await this.callAI([{ role: "user", content: prompt }]);

      this.addMessage("assistant", response, "📄 Page Summary");
    } catch (error: any) {
      console.error("[Summarize] Error:", error);

      if (error.name === "AbortError") {
        this.addSystemMessage("Summarization interrupted");
      } else {
        this.addSystemMessage(`Summarization failed: ${error.message}`);
      }
    } finally {
      this.isProcessing = false;
      this.hideInterruptButton();
    }
  }

  /**
   * Extract and display current page context
   */
  private async extractAndDisplayContext() {
    try {
      const pageData = await window.electronAPI.content.getPageContent();
      const selectedText = await window.electronAPI.content.getSelectedText();

      let contextInfo = "";

      if (pageData) {
        contextInfo += `Title: ${pageData.title}\n`;
        contextInfo += `URL: ${pageData.url}\n`;
        contextInfo += `Content length: ${pageData.content.length} characters\n`;
      }

      if (selectedText) {
        contextInfo += `\nSelected text (${
          selectedText.length
        } chars):\n${selectedText.substring(0, 200)}${
          selectedText.length > 200 ? "..." : ""
        }`;
      }

      if (contextInfo) {
        this.addSystemMessage(contextInfo);
      } else {
        this.addSystemMessage("No context available");
      }
    } catch (error: any) {
      console.error("[Context] Error:", error);
      this.addSystemMessage(`Error extracting context: ${error.message}`);
    }
  }

  /**
   * Paint the connection test bubble using themed data-state colors.
   */
  private setConnectionStatus(
    statusDiv: HTMLElement,
    state: "pending" | "ok" | "error",
    text: string
  ): void {
    statusDiv.dataset.state = state;
    statusDiv.textContent = text;
  }

  /**
   * Test connection to LM Studio
   */
  private async testConnection() {
    const statusDiv = document.getElementById("connection-status");
    if (!statusDiv) return;

    statusDiv.style.display = "block";
    this.setConnectionStatus(statusDiv, "pending", "Testing connection...");

    if (this.settings.provider === "hermes") {
      try {
        const result = await window.electronAPI.hermes.test({
          baseUrl: this.settings.hermesBaseUrl || "",
          profile: this.settings.hermesProfile || "",
          model: this.settings.hermesModel || "",
        });
        if (result && result.ok) {
          this.setConnectionStatus(statusDiv, "ok", `✓ ${result.detail}`);
        } else {
          this.setConnectionStatus(
            statusDiv,
            "error",
            `✗ Connection failed: ${result?.detail || "unknown error"}`
          );
        }
      } catch (error: any) {
        console.error("[Test] Error:", error);
        this.setConnectionStatus(
          statusDiv,
          "error",
          `✗ Connection failed: ${error.message}`
        );
      }

      setTimeout(() => {
        statusDiv.style.display = "none";
      }, 8000);
      return;
    }

    try {
      const response = await fetch(this.settings.apiEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.settings.modelName,
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: 10,
        }),
      });

      if (response.ok) {
        this.setConnectionStatus(statusDiv, "ok", "✓ Connection successful!");
      } else {
        this.setConnectionStatus(
          statusDiv,
          "error",
          `✗ Connection failed: ${response.status} ${response.statusText}`
        );
      }
    } catch (error: any) {
      console.error("[Test] Error:", error);
      this.setConnectionStatus(
        statusDiv,
        "error",
        `✗ Connection failed: ${error.message}`
      );
    }

    setTimeout(() => {
      statusDiv.style.display = "none";
    }, 5000);
  }

  /**
   * Read a file using Electron dialog
   */
  private async readFile() {
    try {
      const result = await window.electronAPI.file.readFile();

      if (result.success) {
        this.showToolOutput(`File: ${result.path}\n\n${result.content}`);
        this.addSystemMessage(`File read: ${result.path}`);
      } else if (result.error !== "User cancelled") {
        this.addSystemMessage(`Error reading file: ${result.error}`);
      }
    } catch (error: any) {
      console.error("[File] Error:", error);
      this.addSystemMessage(`Error: ${error.message}`);
    }
  }

  /**
   * Write a file using Electron dialog
   */
  private async writeFile() {
    // Get content from the in-app modal
    const content = await this.showInputModal("Enter content to write to file:");
    if (!content) return;

    try {
      const result = await window.electronAPI.file.writeFile(content);

      if (result.success) {
        this.addSystemMessage(`File written: ${result.path}`);
      } else if (result.error !== "User cancelled") {
        this.addSystemMessage(`Error writing file: ${result.error}`);
      }
    } catch (error: any) {
      console.error("[File] Error:", error);
      this.addSystemMessage(`Error: ${error.message}`);
    }
  }

  /**
   * Prompt for and execute a script on the current page
   */
  private async executeScriptPrompt() {
    const script = await this.showInputModal(
      "Enter JavaScript to execute on the current page:"
    );
    if (!script) return;

    try {
      const result = await window.electronAPI.content.executeScript(script);

      if (result.success) {
        this.showToolOutput(
          `Script executed successfully.\n\nResult:\n${JSON.stringify(
            result.result,
            null,
            2
          )}`
        );
        this.addSystemMessage("Script executed");
      } else if (result.error !== "User cancelled") {
        this.addSystemMessage(`Script error: ${result.error}`);
      }
    } catch (error: any) {
      console.error("[Script] Error:", error);
      this.addSystemMessage(`Error: ${error.message}`);
    }
  }

  /**
   * Execute a shell command
   */
  private async executeCommand() {
    const input = document.getElementById(
      "shell-command-input"
    ) as HTMLTextAreaElement;
    const command = input.value.trim();

    if (!command) return;

    try {
      const result = await window.electronAPI.shell.executeCommand(command);

      if (result.success) {
        let output = "";
        if (result.stdout) output += `STDOUT:\n${result.stdout}\n`;
        if (result.stderr) output += `STDERR:\n${result.stderr}`;

        this.showToolOutput(output || "Command completed (no output)");
        this.addSystemMessage("Command executed");
        input.value = "";
      } else if (result.error !== "User cancelled") {
        this.showToolOutput(`ERROR:\n${result.error}`);
      }
    } catch (error: any) {
      console.error("[Command] Error:", error);
      this.addSystemMessage(`Error: ${error.message}`);
    }
  }

  /**
   * Show output in the tools panel
   */
  private showToolOutput(output: string) {
    const outputDiv = document.getElementById("tool-output");
    const outputContent = document.getElementById("tool-output-content");

    if (outputDiv && outputContent) {
      outputDiv.style.display = "block";
      outputContent.textContent = output;
    }
  }

  /**
   * Ask the user for a block of text with the in-app modal.
   * Resolves to the text on OK, or null when cancelled (Cancel, Escape, backdrop).
   */
  private showInputModal(title: string): Promise<string | null> {
    return new Promise((resolve) => {
      const overlay = document.getElementById("prompt-modal");
      const titleEl = document.getElementById("prompt-modal-title");
      const input = document.getElementById(
        "prompt-modal-input"
      ) as HTMLTextAreaElement | null;
      const okBtn = document.getElementById("prompt-modal-ok");
      const cancelBtn = document.getElementById("prompt-modal-cancel");

      if (!overlay || !input || !okBtn || !cancelBtn) {
        console.error("[Modal] Prompt modal elements missing");
        resolve(null);
        return;
      }

      if (titleEl) titleEl.textContent = title;
      input.value = "";
      overlay.style.display = "flex";
      input.focus();

      let settled = false;

      function finish(value: string | null) {
        if (settled) return;
        settled = true;
        overlay!.style.display = "none";
        okBtn!.removeEventListener("click", onOk);
        cancelBtn!.removeEventListener("click", onCancel);
        input!.removeEventListener("keydown", onKeyDown);
        overlay!.removeEventListener("mousedown", onOverlayMouseDown);
        resolve(value);
      }

      function onOk() {
        finish(input!.value);
      }

      function onCancel() {
        finish(null);
      }

      function onKeyDown(e: KeyboardEvent) {
        if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          finish(input!.value);
        }
      }

      function onOverlayMouseDown(e: MouseEvent) {
        if (e.target === overlay) finish(null);
      }

      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      input.addEventListener("keydown", onKeyDown);
      overlay.addEventListener("mousedown", onOverlayMouseDown);
    });
  }

  /**
   * Show the interrupt button
   */
  private showInterruptButton() {
    const btn = document.getElementById("interrupt-button");
    if (btn) {
      btn.classList.add("visible");
    }
  }

  /**
   * Hide the interrupt button
   */
  private hideInterruptButton() {
    const btn = document.getElementById("interrupt-button");
    if (btn) {
      btn.classList.remove("visible");
    }
  }

  /**
   * Interrupt current AI operation
   */
  private interruptCurrentOperation() {
    console.log("[Interrupt] User interrupted operation");
    this.agentStopped = true;

    const hermes = this.hermesApi();
    if (this.settings.provider === "hermes" && hermes) {
      try {
        const pending = hermes.abort(this.activeRequestId ?? undefined);
        if (pending && typeof pending.catch === "function") {
          pending.catch(() => undefined);
        }
      } catch (error) {
        console.error("[Interrupt] Hermes abort failed:", error);
      }
    }

    if (this.currentAbortController) {
      this.currentAbortController.abort();
      this.currentAbortController = null;
    }

    this.foldLiveExtras();
    this.clearLiveAssistant();
    this.isProcessing = false;
    this.hideInterruptButton();
    const interruptEl = this.addMessage(
      "system",
      "⛔ Operation interrupted by user"
    );
    this.attachFoldedExtrasTo(interruptEl);
  }
}

// Initialize the application
const aiBrowser = new AIBrowser();
console.log("[AI Browser] Initialized");
