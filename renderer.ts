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
function hermesSystemPrompt(agentMode: boolean): string {
  const base = `You are answering inside AI Browser on the user's laptop.
Your tools run on the Hermes gateway host. The user's open browser tab on the laptop is controlled by these tools: mcp_user_browser_navigate, mcp_user_browser_read_page, mcp_user_browser_run_script. Use them to move that tab, read that page, or run page script (the user approves each script on their screen). Do not use any other browser tool for the user's open tab.
The user message may include the open page title, URL, and selected text. Trust that block as the page they are looking at.
Use your own web tools only for research that is not already the open tab.`;

  if (!agentMode) return base;

  return `${base}

Agent Mode is on. To act on the user's browser tab with AI Browser's local tools, emit a fenced action block holding one JSON object (or a JSON array of them):
\`\`\`action
{"tool":"navigate","args":{"url":"https://example.com"}}
\`\`\`
Local tools (tool + args):
- navigate {"url": "..."}
- search {"query": "..."}
- read_page {}
- snapshot {} (numbered refs e1, e2, ...; call this before acting on a ref)
- click {"ref"|"selector"|"text": "..."}
- type {"ref"|"selector", "text": "...", "clear"?: true, "submit"?: true}
- press_key {"key": "Enter"}
- scroll {"direction"?: "up"|"down"|"top"|"bottom"|"intoView", "ref"|"selector"?, "amount"?: 600}
- wait_for {"text"?, "textGone"?, "selector"?, "urlContains"?, "timeoutMs"?}
- highlight {"ref"|"selector"}
- select_option {"ref"|"selector", "value": "..."}
- find {"text"?, "selector"?, "limit"?} (search visible text or a CSS selector; selector matches get refs)
- screenshot {"ref"?} (saves a PNG to disk; the result returns its path)
- console {"clear"?, "limit"?} (recent page console messages)
- network {"filter"?, "limit"?} (recent page network requests)
- upload_file {"ref", "path"} (absolute path to a local file; always asks the user)
- script {"script": "..."}
- tabs {"op": "list"|"new"|"select"|"close", "tabId"?: "t1", "url"?: "..."} (list/new/select/close browser tabs; each tab has its own snapshot refs)
Every page tool (navigate, search, read_page, snapshot, click, type, press_key, scroll, wait_for, highlight, select_option, find, screenshot, console, network, upload_file, script) also accepts an optional "tabId" argument; when omitted it targets the active tab.
Page JS dialogs (alert/confirm/prompt) are auto-handled: alerts are dismissed, confirms accepted, prompts accepted with an empty string; each is reported in the "dialogs" field of the next action result.
Each action needs the user's approval unless auto-approve is on. After the actions run you get their JSON results plus the current page URL and title, then you choose the next step or give the final answer. Do not use [ACTION:...] tokens.`;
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

  constructor() {
    // Load settings from localStorage or use defaults
    this.settings = this.loadSettings();
    this.loadTheme();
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
    });

    // Auto-Approve toggle
    const autoApproveToggle = document.getElementById(
      "auto-approve-toggle"
    ) as HTMLInputElement;
    autoApproveToggle?.addEventListener("change", (e) => {
      this.autoApprove = (e.target as HTMLInputElement).checked;
      this.saveAutoApprove();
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
  }

  /**
   * Save auto-approve setting to localStorage
   */
  private saveAutoApprove() {
    localStorage.setItem("auto-approve", this.autoApprove.toString());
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
      const label = this.sidebarCollapsed ? "Show sidebar" : "Hide sidebar";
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
   * Add a message to the chat UI
   */
  private addMessage(
    role: "user" | "assistant" | "system",
    content: string,
    context?: string
  ) {
    const messagesContainer = document.getElementById("chat-messages");
    if (!messagesContainer) return;

    const messageDiv = document.createElement("div");
    messageDiv.className = `message ${role}`;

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
    contentDiv.textContent = content;
    messageDiv.appendChild(contentDiv);

    // Add timestamp (except for system messages)
    if (role !== "system") {
      const timestamp = document.createElement("div");
      timestamp.className = "message-time";
      timestamp.textContent = new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      messageDiv.appendChild(timestamp);
    }

    messagesContainer.appendChild(messageDiv);

    // Smooth scroll to bottom with a slight delay for animation
    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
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
    const messagesContainer = document.getElementById("chat-messages");
    if (messagesContainer) {
      messagesContainer.textContent = "";
    }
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
   * Register exactly one hermes-chunk listener for the lifetime of the window.
   */
  private setupHermesStreaming() {
    if (this.hermesChunkListenerBound) return;
    const api = this.hermesApi();
    if (!api || typeof api.onChunk !== "function") {
      console.warn("[Hermes] hermes.onChunk is not available");
      return;
    }
    api.onChunk((data) => this.handleHermesChunk(data));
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
    container.appendChild(messageDiv);

    this.liveAssistantEl = messageDiv;
    this.liveAssistantTextEl = textSpan;
    this.liveAssistantText = "";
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
    const messagesContainer = document.getElementById("chat-messages");
    if (messagesContainer) {
      messagesContainer.textContent = "";
    }
    this.hideHistoryPanel();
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
      this.transcript = messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ ...m }));

      const messagesContainer = document.getElementById("chat-messages");
      if (messagesContainer) {
        messagesContainer.textContent = "";
      }
      this.clearLiveAssistant();

      for (const message of messages) {
        this.addMessage(message.role, message.content);
      }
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
      empty.textContent = "Allowed actions are unavailable.";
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
      empty.textContent = "No always-allow rules yet.";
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
      revokeBtn.textContent = "Revoke";
      revokeBtn.title = `Revoke ${labelText}`;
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
        this.addSystemMessage("Could not revoke that allowed action");
        showToast("Could not revoke allowed action", "error");
      } else {
        this.addSystemMessage("Allowed action revoked");
        showToast("Allowed action revoked", "success");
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

    if (useContext) {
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
   * Send a message to the AI
   */
  private async sendMessage() {
    const chatInput = document.getElementById(
      "chat-input"
    ) as HTMLTextAreaElement;
    const userMessage = chatInput.value.trim();

    if (!userMessage || this.isProcessing) return;

    chatInput.value = "";
    this.isProcessing = true;
    this.showInterruptButton();
    this.agentStopped = false;
    this.agentRunId++;
    const runId = this.agentRunId;

    // Build context-aware prompt
    const prompt = await this.buildContextPrompt(userMessage);

    // Add user message to UI
    this.addMessage("user", userMessage);

    // Add message to conversation history
    this.messages.push({ role: "user", content: prompt });
    this.transcript.push({ role: "user", content: userMessage });

    let completedAssistantTurn = false;

    try {
      // Call AI API
      const response = await this.callAI(this.messages);

      // Add assistant response to UI and history
      this.addMessage("assistant", response);
      this.messages.push({ role: "assistant", content: response });
      this.transcript.push({ role: "assistant", content: response });
      completedAssistantTurn = true;

      // Agent mode: run the bounded action loop
      if (this.agentMode) {
        await this.runAgentLoop(response, runId);
      }
    } catch (error: any) {
      console.error("[AI] Error:", error);

      if (error.name === "AbortError") {
        this.addSystemMessage("Request interrupted by user");
      } else {
        this.addSystemMessage(
          `Error: ${error.message || "Failed to get AI response"}`
        );
      }
    } finally {
      this.isProcessing = false;
      this.hideInterruptButton();
      if (completedAssistantTurn && this.transcript.length > 0) {
        await this.persistConversation();
      }
    }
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
      { role: "system", content: hermesSystemPrompt(this.agentMode) },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const hermes = this.hermesApi();
    this.hermesRequestCounter += 1;
    const requestId = `h${Date.now()}-${this.hermesRequestCounter}`;
    this.activeRequestId = requestId;
    this.clearLiveAssistant();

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
      // Drop the temporary streaming bubble before the final addMessage, on
      // error, or on abort.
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

      this.addMessage("assistant", nextResponse);
      this.messages.push({ role: "assistant", content: nextResponse });
      this.transcript.push({ role: "assistant", content: nextResponse });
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

    this.clearLiveAssistant();
    this.isProcessing = false;
    this.hideInterruptButton();
    this.addSystemMessage("⛔ Operation interrupted by user");
  }
}

// Initialize the application
const aiBrowser = new AIBrowser();
console.log("[AI Browser] Initialized");
