/**
 * Main Process - Electron Entry Point
 * Handles window creation, BrowserView management, and IPC communication
 */

import {
  app,
  BrowserWindow,
  BrowserView,
  ipcMain,
  dialog,
  shell,
  session,
  safeStorage,
} from "electron";
import * as path from "path";
import * as fs from "fs";
import { exec } from "child_process";
import { promisify } from "util";
import * as http from "http";
import * as crypto from "crypto";

const execAsync = promisify(exec);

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
let browserView: BrowserView | null = null;

// Security: Keep track of allowed operations
const pendingOperations = new Map<string, { approved: boolean; data: any }>();

/**
 * Setup ad blocker
 */
function setupAdBlocker() {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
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

/**
 * Create the main application window with integrated browser view
 */
function createWindow() {
  mainWindow = new BrowserWindow({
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
  });

  // Create BrowserView for web content
  browserView = new BrowserView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: true,
    },
  });

  mainWindow.setBrowserView(browserView);

  // Load the main UI
  mainWindow.loadFile(path.join(__dirname, "../src/index.html"));

  // Show window when ready
  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    updateBrowserViewBounds();
  });

  // Handle window resize
  mainWindow.on("resize", updateBrowserViewBounds);

  mainWindow.on("closed", () => {
    mainWindow = null;
    browserView = null;
  });

  // Navigation handlers for BrowserView
  setupBrowserViewHandlers();
}

/**
 * Update BrowserView bounds to account for sidebar (400px right panel)
 */
function updateBrowserViewBounds() {
  if (!mainWindow || !browserView) return;

  const bounds = mainWindow.getBounds();
  const sidebarWidth = 450; // AI sidebar width
  const toolbarHeight = 60; // Navigation toolbar height

  browserView.setBounds({
    x: 0,
    y: toolbarHeight,
    width: bounds.width - sidebarWidth,
    height: bounds.height - toolbarHeight,
  });
}

/**
 * Setup event handlers for BrowserView navigation
 */
function setupBrowserViewHandlers() {
  if (!browserView) return;

  const webContents = browserView.webContents;

  // Navigation events
  webContents.on("did-start-loading", () => {
    mainWindow?.webContents.send("browser-loading", true);
  });

  webContents.on("did-stop-loading", () => {
    mainWindow?.webContents.send("browser-loading", false);
    sendPageInfo();
  });

  webContents.on("did-navigate", (event, url) => {
    mainWindow?.webContents.send("browser-navigated", {
      url,
      canGoBack: webContents.canGoBack(),
      canGoForward: webContents.canGoForward(),
    });
  });

  webContents.on("did-navigate-in-page", (event, url) => {
    mainWindow?.webContents.send("browser-navigated", {
      url,
      canGoBack: webContents.canGoBack(),
      canGoForward: webContents.canGoForward(),
    });
  });

  webContents.on("page-title-updated", (event, title) => {
    mainWindow?.webContents.send("browser-title-updated", title);
  });

  // Security: Open external links in default browser
  webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
}

/**
 * Send current page information to renderer
 */
async function sendPageInfo() {
  if (!browserView) return;

  try {
    const url = browserView.webContents.getURL();
    const title = browserView.webContents.getTitle();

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

async function navigateToUrl(url: string): Promise<string | null> {
  if (!browserView) return null;
  const targetUrl = normalizeTargetUrl(url);
  await browserView.webContents.loadURL(targetUrl);
  return browserView.webContents.getURL();
}

ipcMain.handle("navigate-to", async (event, url: string) => {
  if (!browserView) return;
  try {
    await navigateToUrl(url);
  } catch (error: any) {
    // ERR_ABORTED on redirects is normal; log the rest
    console.error("[Nav] loadURL failed:", error?.message || error);
  }
});

ipcMain.handle("navigate-back", async () => {
  if (browserView?.webContents.canGoBack()) {
    browserView.webContents.goBack();
  }
});

ipcMain.handle("navigate-forward", async () => {
  if (browserView?.webContents.canGoForward()) {
    browserView.webContents.goForward();
  }
});

ipcMain.handle("reload-page", async () => {
  browserView?.webContents.reload();
});

ipcMain.handle("stop-loading", async () => {
  browserView?.webContents.stop();
});

// Page content extraction
async function extractPageContent(): Promise<{
  url: string;
  title: string;
  content: string;
} | null> {
  if (!browserView) return null;

  try {
    const url = browserView.webContents.getURL();
    // Nothing loaded yet: executeJavaScript never resolves on a blank view
    if (!url || url === "about:blank") return null;
    const title = browserView.webContents.getTitle();

    // Extract page text content
    const content = await Promise.race([
      browserView.webContents.executeJavaScript(`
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

ipcMain.handle("get-page-content", async () => extractPageContent());

// Get selected text
ipcMain.handle("get-selected-text", async () => {
  if (!browserView) return null;

  try {
    const selectedText = await browserView.webContents.executeJavaScript(`
      window.getSelection().toString();
    `);

    return selectedText;
  } catch (error) {
    console.error("Error getting selected text:", error);
    return null;
  }
});

// Execute JavaScript in page (with user approval)
async function confirmAndRunScript(script: string): Promise<{
  success: boolean;
  result?: any;
  error?: string;
}> {
  if (!browserView) return { success: false, error: "No browser view" };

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
    const execResult = await browserView.webContents.executeJavaScript(script);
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

// File operations (with user approval)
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
    const content = fs.readFileSync(filePath, "utf-8");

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

// Shell command execution (sandboxed and confirmed)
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

    // Execute command with timeout
    const { stdout, stderr } = await execAsync(command, {
      timeout: 30000, // 30 second timeout
      maxBuffer: 1024 * 1024, // 1MB max output
    });

    console.log("[Security] Command executed:", command);
    return { success: true, stdout, stderr };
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

ipcMain.handle("hermes-abort", async () => {
  if (hermesAbortController) {
    hermesAbortedByUser = true;
    hermesAbortController.abort(new Error("Request aborted by user"));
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
    throw new Error(`Hermes request failed: ${error?.message || error}`);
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
      const detail =
        data?.error?.message || body.slice(0, 300) || response.statusText;
      if (response.status === 409 || code === "admission_conflict") {
        throw new Error(
          `Hermes refused the request (admission_conflict, HTTP 409): ${detail}`
        );
      }
      throw new Error(
        `Hermes HTTP ${response.status}${code ? ` (${code})` : ""}: ${detail}`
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
 * Phase 2 remote control
 * Authenticated HTTP listener on this laptop's Tailscale address so Hermes on the
 * gateway host can act on the open tab: navigate, read page text, run script.
 * The script call always shows the same confirmation dialog as the UI path.
 */

const REMOTE_CONTROL_HOST =
  process.env.AI_BROWSER_REMOTE_HOST || "127.0.0.1";
const REMOTE_CONTROL_PORT = Number(process.env.AI_BROWSER_REMOTE_PORT || 8643);
const REMOTE_BODY_LIMIT = 256 * 1024;

function remoteTokenFile(): string {
  return path.join(app.getPath("userData"), "remote-token.json");
}

function getRemoteToken(): string {
  const file = remoteTokenFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed.token === "string" && parsed.token.length >= 32) {
      return parsed.token;
    }
  } catch {}
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, JSON.stringify({ token }), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(file, 0o600);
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

function startRemoteControl(): void {
  const token = getRemoteToken();
  const server = http.createServer(async (req, res) => {
    const finish = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const auth = String(req.headers.authorization || "");
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!tokenMatches(provided, token)) {
      return finish(401, { error: "unauthorized" });
    }

    const pathname = (req.url || "").split("?")[0];
    try {
      if (req.method === "GET" && pathname === "/v1/page") {
        const page = await extractPageContent();
        if (!page) return finish(503, { error: "no page loaded" });
        return finish(200, page);
      }

      if (req.method === "POST" && pathname === "/v1/navigate") {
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
        const finalUrl = await navigateToUrl(parsed.url);
        if (finalUrl === null) return finish(503, { error: "no browser view" });
        return finish(200, { ok: true, url: finalUrl });
      }

      if (req.method === "POST" && pathname === "/v1/script") {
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
        const result = await confirmAndRunScript(parsed.script);
        return finish(200, result);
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
  server.listen(REMOTE_CONTROL_PORT, REMOTE_CONTROL_HOST, () => {
    console.log(
      `[Remote] listening on http://${REMOTE_CONTROL_HOST}:${REMOTE_CONTROL_PORT}`
    );
  });
}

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
    setupAdBlocker();
    createWindow();
    startRemoteControl();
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
