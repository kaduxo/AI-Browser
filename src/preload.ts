/**
 * Preload Script - Secure bridge between main and renderer processes
 * Exposes safe IPC methods to the renderer via contextBridge
 */

import { contextBridge, ipcRenderer } from "electron";

// Shared page tool types (mirror the main-process contract)
export type PageRef = {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  href?: string;
  box: { x: number; y: number; w: number; h: number };
};

export type SnapshotResult =
  | {
      ok: true;
      snapshotId: string;
      url: string;
      title: string;
      refs: PageRef[];
      text: string;
      textLength: number;
    }
  | { ok: false; error: { code: string; message: string } };

export type PageActionError = { code: string; message: string };

export type PageDialogEntry = { type: string; message: string; ts: number };

export type PageActionResult =
  | {
      ok: true;
      tool: string;
      url?: string;
      title?: string;
      data?: any;
      dialogs?: PageDialogEntry[];
    }
  | {
      ok: false;
      tool: string;
      error: PageActionError;
      dialogs?: PageDialogEntry[];
    };

export type NavigateResult = { ok: boolean; url: string; title: string };

// Tab manager types (mirror the main-process tab payload, slice 3)
export type TabSummary = {
  id: string;
  title: string;
  url: string;
  active: boolean;
  favicon?: string | null;
  // Slice 7: memory saver — true while the tab is frozen.
  sleeping?: boolean;
};

export type TabsPayload = {
  tabs: TabSummary[];
  activeTabId: string | null;
};

export type TabCreateResult = TabsPayload & { tabId: string };

// Layout types (slice 6: runtime sidebar/toolbar/tab-strip geometry)
export type LayoutPatch = {
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  toolbarHeight?: number;
  tabBarHeight?: number;
};

// Hermes chat types (slice 4: streaming + saved conversations)
export type HermesChatMessage = { role: string; content: string };

export type HermesChatArgs = {
  baseUrl: string;
  profile?: string;
  model?: string;
  messages: HermesChatMessage[];
  temperature?: number;
  maxTokens?: number;
};

export type HermesChatStreamArgs = HermesChatArgs & { requestId: string };

export type HermesChatResult = {
  content: string;
  finishReason: string;
  errorCode: string;
  iterationBudgetExhausted: boolean;
};

export type HermesChunkData = { requestId: string; delta: string };

// Slice 7: live agent timeline + status + approval + reasoning events
export type HermesToolEvent = {
  requestId: string;
  tool?: string;
  emoji?: string;
  label?: string;
  toolCallId?: string;
  status?: "running" | "completed" | string;
  [key: string]: unknown;
};

export type HermesReasoningData = { requestId: string; delta: string };

export type HermesStatusEvent = {
  requestId: string;
  kind?: string;
  text?: string;
  [key: string]: unknown;
};

export type HermesApprovalEvent = {
  requestId: string;
  [key: string]: unknown;
};

export type HermesConnectArgs = {
  baseUrl: string;
  apiKey?: string;
  profile?: string;
  model?: string;
};

export type HermesConnectError = { code: string; message: string; hint: string };

export type HermesConnectResult = {
  ok: boolean;
  latencyMs: number;
  reply?: string;
  error?: HermesConnectError;
};

// Conversation persistence types
export type ConversationSummary = {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
};

export type ConversationRecord = {
  id: string;
  title: string;
  updatedAt: number;
  messages: HermesChatMessage[];
};

export type ConversationSaveArgs = {
  id?: string;
  title: string;
  messages: HermesChatMessage[];
};

export type ConversationSaveResult = {
  id: string;
  title: string;
  updatedAt: number;
};

// Navigation API
const navigationAPI = {
  navigateTo: (url: string): Promise<NavigateResult> =>
    ipcRenderer.invoke("navigate-to", url),
  navigateBack: () => ipcRenderer.invoke("navigate-back"),
  navigateForward: () => ipcRenderer.invoke("navigate-forward"),
  reload: () => ipcRenderer.invoke("reload-page"),
  stop: () => ipcRenderer.invoke("stop-loading"),

  // Event listeners
  onNavigated: (callback: (data: any) => void) => {
    ipcRenderer.on("browser-navigated", (event, data) => callback(data));
  },
  onLoading: (callback: (loading: boolean) => void) => {
    ipcRenderer.on("browser-loading", (event, loading) => callback(loading));
  },
  onTitleUpdated: (callback: (title: string) => void) => {
    ipcRenderer.on("browser-title-updated", (event, title) => callback(title));
  },
  onPageInfoUpdated: (callback: (info: any) => void) => {
    ipcRenderer.on("page-info-updated", (event, info) => callback(info));
  },
  // Slice 6: Ctrl/Cmd+L pressed anywhere (main-level shortcut) → focus url bar.
  onFocusUrlBar: (callback: () => void) => {
    ipcRenderer.on("focus-url-bar", () => callback());
  },
};

// Tab manager API (slice 3: WebContentsView tabs)
const tabsAPI = {
  list: (): Promise<TabsPayload> => ipcRenderer.invoke("tab-list"),
  create: (url?: string): Promise<TabCreateResult> =>
    ipcRenderer.invoke("tab-new", url),
  close: (id: string): Promise<TabsPayload> =>
    ipcRenderer.invoke("tab-close", id),
  select: (id: string): Promise<TabsPayload> =>
    ipcRenderer.invoke("tab-select", id),
  // Slice 6: drag-reorder + reopen last closed tab
  move: (id: string, index: number): Promise<TabsPayload> =>
    ipcRenderer.invoke("tab-move", id, index),
  reopen: (): Promise<TabsPayload> => ipcRenderer.invoke("tab-reopen"),
  // Slice 7: memory saver (sleep inactive tabs after N minutes, 0 = off)
  setSleep: (minutes: number): Promise<{ ok: boolean; minutes: number }> =>
    ipcRenderer.invoke("tab-sleep-set", { minutes }),
  getSleep: (): Promise<{ minutes: number }> =>
    ipcRenderer.invoke("tab-sleep-get"),
  onUpdated: (callback: (payload: TabsPayload) => void) =>
    ipcRenderer.on("browser-tabs-updated", (_event, payload) => callback(payload)),
};

// Layout API (slice 6: sidebar resize/collapse + toolbar/tab-strip height)
const layoutAPI = {
  set: (partial: LayoutPatch): Promise<{ ok: true }> =>
    ipcRenderer.invoke("layout-set", partial),
};

// Page content API
const contentAPI = {
  getPageContent: () => ipcRenderer.invoke("get-page-content"),
  getSelectedText: () => ipcRenderer.invoke("get-selected-text"),
  executeScript: (script: string) =>
    ipcRenderer.invoke("execute-script", script),
};

// Page automation API (snapshot refs + shared tool actions)
const pageAPI = {
  snapshot: (args?: { maxText?: number; tabId?: string }): Promise<SnapshotResult> =>
    ipcRenderer.invoke("page-snapshot", args),
  runAction: (
    tool: string,
    args?: Record<string, unknown>,
    opts?: { auto?: boolean }
  ): Promise<PageActionResult> => ipcRenderer.invoke("page-action", tool, args, opts),
  setAutoApprove: (enabled: boolean): Promise<{ ok: boolean; autoApprove: boolean }> =>
    ipcRenderer.invoke("auto-approve-set", enabled),
  auditTail: (): Promise<{ lines: string[] }> =>
    ipcRenderer.invoke("page-audit-tail"),
};

// File system API (with dialogs)
const fileAPI = {
  readFile: () => ipcRenderer.invoke("read-file"),
  writeFile: (content: string, suggestedName?: string) =>
    ipcRenderer.invoke("write-file", content, suggestedName),
};

// Shell API (with confirmation)
const shellAPI = {
  executeCommand: (command: string) =>
    ipcRenderer.invoke("execute-command", command),
};

// Agent API
const agentAPI = {
  confirmAction: (action: string, details: string) =>
    ipcRenderer.invoke("confirm-agent-action", action, details),
};

// Ad blocker API
const adBlockerAPI = {
  setEnabled: (enabled: boolean) =>
    ipcRenderer.invoke("set-ad-blocker", enabled),
  getStatus: () => ipcRenderer.invoke("get-ad-blocker-status"),
};

// Hermes API (messages go to the main process; the key stays there)
const hermesAPI = {
  setKey: (key: string) => ipcRenderer.invoke("hermes-set-key", key),
  keyStatus: () => ipcRenderer.invoke("hermes-key-status"),
  chat: (args: HermesChatArgs): Promise<HermesChatResult> =>
    ipcRenderer.invoke("hermes-chat", args),
  chatStream: (args: HermesChatStreamArgs): Promise<HermesChatResult> =>
    ipcRenderer.invoke("hermes-chat-stream", args),
  abort: (requestId?: string) => ipcRenderer.invoke("hermes-abort", requestId),
  onChunk: (callback: (data: HermesChunkData) => void): (() => void) => {
    const listener = (_event: unknown, data: HermesChunkData) => callback(data);
    ipcRenderer.on("hermes-chunk", listener);
    return () => {
      ipcRenderer.removeListener("hermes-chunk", listener);
    };
  },
  test: (args: { baseUrl: string; profile?: string; model?: string }) =>
    ipcRenderer.invoke("hermes-test", args),
  // Slice 7: friendly connect test (tiny chat completion, friendly error codes)
  connectTest: (args: HermesConnectArgs): Promise<HermesConnectResult> =>
    ipcRenderer.invoke("hermes-connect-test", args),
  // Slice 7: live agent tool-call timeline / status / approval / thinking
  onToolEvent: (callback: (data: HermesToolEvent) => void): (() => void) => {
    const listener = (_event: unknown, data: HermesToolEvent) => callback(data);
    ipcRenderer.on("hermes-tool-event", listener);
    return () => {
      ipcRenderer.removeListener("hermes-tool-event", listener);
    };
  },
  onReasoning: (callback: (data: HermesReasoningData) => void): (() => void) => {
    const listener = (_event: unknown, data: HermesReasoningData) => callback(data);
    ipcRenderer.on("hermes-reasoning", listener);
    return () => {
      ipcRenderer.removeListener("hermes-reasoning", listener);
    };
  },
  onStatus: (callback: (data: HermesStatusEvent) => void): (() => void) => {
    const listener = (_event: unknown, data: HermesStatusEvent) => callback(data);
    ipcRenderer.on("hermes-status", listener);
    return () => {
      ipcRenderer.removeListener("hermes-status", listener);
    };
  },
  onApproval: (callback: (data: HermesApprovalEvent) => void): (() => void) => {
    const listener = (_event: unknown, data: HermesApprovalEvent) => callback(data);
    ipcRenderer.on("hermes-approval", listener);
    return () => {
      ipcRenderer.removeListener("hermes-approval", listener);
    };
  },
};

// Saved conversations API (slice 4)
const conversationsAPI = {
  list: (): Promise<{ conversations: ConversationSummary[] }> =>
    ipcRenderer.invoke("conversations-list"),
  get: (id: string): Promise<ConversationRecord | null> =>
    ipcRenderer.invoke("conversations-get", id),
  save: (args: ConversationSaveArgs): Promise<ConversationSaveResult> =>
    ipcRenderer.invoke("conversations-save", args),
  remove: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("conversations-delete", id),
};

// Permission rules API (slice 5: persistent per-site "Always allow" rules)
export type PermissionRule = { key: string; tool: string; host: string };

const permissionsAPI = {
  list: (): Promise<{ rules: PermissionRule[] }> =>
    ipcRenderer.invoke("permission-rules-list"),
  revoke: (key: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("permission-rules-revoke", key),
};

// Remote control API (slice 5: runtime config + token rotation)
export type RemoteControlStatus = {
  enabled: boolean;
  readonly: boolean;
  host: string;
  port: number;
};

export type RemoteControlConfig = { enabled?: boolean; readonly?: boolean };

const remoteAPI = {
  status: (): Promise<RemoteControlStatus> =>
    ipcRenderer.invoke("remote-control-status"),
  setConfig: (config: RemoteControlConfig): Promise<RemoteControlStatus> =>
    ipcRenderer.invoke("remote-control-config-set", config),
  rotateToken: (): Promise<{ token: string }> =>
    ipcRenderer.invoke("remote-control-rotate-token"),
};

// Slice 7: system helpers (external links, update check, LM Studio detect,
// privacy / clear browsing data)
export type LmStudioDetectResult = {
  reachable: boolean;
  models: string[];
  error?: string;
  baseUrl?: string;
};

export type UpdateCheckResult = {
  current: string;
  latest?: string;
  tag?: string;
  url?: string;
  available: boolean;
  error?: string;
};

export type ClearBrowsingDataWhat = "cookies" | "cache" | "all";

const systemAPI = {
  // https only; anything else is refused in main
  openExternal: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("open-external", url),
  clearBrowsingData: (
    what: ClearBrowsingDataWhat = "all"
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("clear-browsing-data", what),
  updateCheck: (): Promise<UpdateCheckResult> =>
    ipcRenderer.invoke("update-check"),
  lmstudioDetect: (): Promise<LmStudioDetectResult> =>
    ipcRenderer.invoke("lmstudio-detect"),
};

// Slice 7: downloads (ring buffer in main, last 50)
export type DownloadState =
  | "progressing"
  | "completed"
  | "cancelled"
  | "interrupted";

export type DownloadRecord = {
  id: string;
  filename: string;
  url: string;
  totalBytes: number;
  receivedBytes: number;
  state: DownloadState;
  path?: string;
  startedAt: number;
};

export type DownloadsPayload = { downloads: DownloadRecord[] };

const downloadsAPI = {
  list: (): Promise<DownloadsPayload> => ipcRenderer.invoke("downloads-list"),
  cancel: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("download-cancel", id),
  open: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("download-open", id),
  clear: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("downloads-clear"),
  onUpdated: (
    callback: (payload: DownloadsPayload) => void
  ): (() => void) => {
    const listener = (_event: unknown, payload: DownloadsPayload) =>
      callback(payload);
    ipcRenderer.on("downloads-updated", listener);
    return () => {
      ipcRenderer.removeListener("downloads-updated", listener);
    };
  },
};

// Slice 7: memory saver (sleep inactive tabs after N minutes, 0 = off)
export type TabSleepArgs = { minutes: number };
export type TabSleepResult = { ok: boolean; minutes: number };

const tabSleepAPI = {
  set: (args: TabSleepArgs | number): Promise<TabSleepResult> =>
    ipcRenderer.invoke(
      "tab-sleep-set",
      typeof args === "number" ? { minutes: args } : args
    ),
  get: (): Promise<{ minutes: number }> => ipcRenderer.invoke("tab-sleep-get"),
};

// Expose APIs to renderer
const systemOpenExternal = (url: string) => systemAPI.openExternal(url);
const systemClearBrowsingData = (what?: ClearBrowsingDataWhat) =>
  systemAPI.clearBrowsingData(what);
const systemUpdateCheck = () => systemAPI.updateCheck();
const systemLmstudioDetect = () => systemAPI.lmstudioDetect();

contextBridge.exposeInMainWorld("electronAPI", {
  navigation: navigationAPI,
  tabs: tabsAPI,
  layout: layoutAPI,
  content: contentAPI,
  page: pageAPI,
  file: fileAPI,
  shell: shellAPI,
  agent: agentAPI,
  adBlocker: adBlockerAPI,
  hermes: hermesAPI,
  conversations: conversationsAPI,
  permissions: permissionsAPI,
  remote: remoteAPI,
  // Slice 7 additions (namespaced + flattened aliases for the renderer)
  system: systemAPI,
  openExternal: systemOpenExternal,
  clearBrowsingData: systemClearBrowsingData,
  updateCheck: systemUpdateCheck,
  lmstudioDetect: systemLmstudioDetect,
  lmStudio: { detect: systemLmstudioDetect },
  lmstudio: { detect: systemLmstudioDetect },
  hermesConnectTest: (args: HermesConnectArgs) => hermesAPI.connectTest(args),
  downloads: downloadsAPI,
  downloadsAPI,
  tabSleep: tabSleepAPI,
});

// Type definitions for TypeScript
export interface ElectronAPI {
  navigation: typeof navigationAPI;
  tabs: typeof tabsAPI;
  layout: typeof layoutAPI;
  content: typeof contentAPI;
  page: typeof pageAPI;
  file: typeof fileAPI;
  shell: typeof shellAPI;
  agent: typeof agentAPI;
  adBlocker: typeof adBlockerAPI;
  hermes: typeof hermesAPI;
  conversations: typeof conversationsAPI;
  permissions: typeof permissionsAPI;
  remote: typeof remoteAPI;
  system: typeof systemAPI;
  openExternal: typeof systemOpenExternal;
  clearBrowsingData: typeof systemClearBrowsingData;
  updateCheck: typeof systemUpdateCheck;
  lmstudioDetect: typeof systemLmstudioDetect;
  lmStudio: { detect: typeof systemLmstudioDetect };
  lmstudio: { detect: typeof systemLmstudioDetect };
  hermesConnectTest: (args: HermesConnectArgs) => Promise<HermesConnectResult>;
  downloads: typeof downloadsAPI;
  downloadsAPI: typeof downloadsAPI;
  tabSleep: typeof tabSleepAPI;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
