# AI Browser

A privacy-first Electron desktop browser with an AI sidekick: chat with the page you are on using local LLMs (LM Studio), Anthropic, or a Hermes Agent gateway, and let an AI agent drive the real browser through 19 page tools (MCP). Multi-tab, permission tiers with an audit log, streaming chat with a live agent tool-call timeline, five themes, English/Português UI.

[![CI/CD](https://github.com/kaduxo/ai-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/kaduxo/ai-browser/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/release/kaduxo/ai-browser.svg)](https://github.com/kaduxo/ai-browser/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/kaduxo/ai-browser/total.svg)](https://github.com/kaduxo/ai-browser/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![Electron](https://img.shields.io/badge/Electron-28.0.0-blue?logo=electron)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3.3-blue?logo=typescript)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green?logo=node.js)](https://nodejs.org/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Code of Conduct](https://img.shields.io/badge/Code%20of%20Conduct-Contributor%20Covenant-purple.svg)](CODE_OF_CONDUCT.md)

## What's new in v2.1.1

- **The Hermes agent knows it lives in the browser**: the embedded prompt tells
  the agent where it is, lists all 19 `mcp__user_browser__*` tools, and
  describes a human-like browsing loop (read the page, snapshot refs, click or
  type, verify, report) with speed rules — batch tool calls, skip screenshot /
  `run_script` detours, stop when the task is done.
- **Automatic page context** for Hermes: the open tab's title, URL and
  selected text are attached to every turn (no checkbox needed).
- **Auto-Approve covers the Hermes agent too**: with Agent Mode +
  Auto-Approve on, remote navigate / click / type / tabs actions run with no
  dialog (audit log records `decision: "auto"`). `run_script` and
  `upload_file` always ask on screen; Auto-Approve is off by default.
- **One action path**: Hermes drives the browser only through its native MCP
  tools; the local fenced action-block loop stays for LM Studio / Anthropic.

## What's new in v2.1

- **Onboarding wizard**: first launch walks through three steps — welcome +
  theme picker, provider choice (LM Studio / Anthropic / Hermes), and a
  summary — then saves settings. Re-open it any time from Settings → **Run
  setup again**.
- **LM Studio auto-detect**: the wizard's "Detect LM Studio" button probes the
  local LM Studio server and fills the model list and base URL for you.
- **Hermes connect test**: a "Test connection" button sends a tiny chat
  request to the configured Hermes gateway and reports latency + reply or a
  plain-language error with a hint (unreachable, bad key, wrong URL, timeout).
- **Markdown chat**: assistant replies render safely (fenced code blocks with
  a Copy button, inline code, bold/italic, headings, lists, links, quotes,
  rules). **Prompt chips** suggest first questions on an empty chat, and each
  message has hover actions: Copy, Regenerate (assistant) and Delete. Failed
  requests show a friendly error card with a Retry button instead of a raw
  exception.
- **Live agent tool-call timeline**: while the Hermes agent works, the chat
  shows an **Agent activity** card with one row per tool call (emoji + label,
  spinner while running, ✓ when done). When the answer finishes the card
  collapses to a `🧰 N tool calls ▾` summary you can expand. The timeline is
  driven by the gateway's SSE `hermes.tool.progress` events (plus
  `hermes.status` and `approval.request`), alongside streamed
  `reasoning_content` shown in a collapsible Thinking block.
- **Help overlay**: press `?` (or the toolbar `?` button) for the shortcut
  table, agent mode notes, permission tiers and where local data lives.
- **English / Português UI**: language selector in Settings → Appearance, with
  the initial language picked from your system locale.
- **Update check banner**: on startup the app asks GitHub for the latest
  release and shows a dismissible "vX.Y.Z available — View release" banner in
  the sidebar when a newer version exists.
- **Privacy & downloads panel**: Settings gains a "Clear browsing data" action
  (cookies, storage, cache) and a downloads list with cancel/open/clear.
- **Tab sleeping (memory saver)**: optionally freeze inactive tabs after 15,
  30 or 60 minutes in Settings → Browser; they wake automatically when
  selected.
- **App icon**: new 512×512 flat icon (`assets/icon.svg` / `assets/icon.png`),
  wired into the Electron Forge packager config.

## Features

### 🌐 Full-Featured Browser
- **Navigation Controls**: Back, forward, reload, URL bar with smart search
- **BrowserView Integration**: Secure, isolated web content rendering
- **Modern UI**: Clean interface with Tailwind CSS styling

### 🤖 AI-Powered Assistance
- **Context-Aware Chat**: AI automatically understands the current page context
- **Instant Summaries**: One-click page summarization
- **Smart Prompts**: Automatically includes page title, URL, and content in queries
- **Selected Text Support**: AI can work with highlighted text

### 🔧 LM Studio Integration
- **Local LLMs**: Works with LM Studio's OpenAI-compatible API
- **Configurable Models**: Support for Llama, Mistral, and other models
- **Adjustable Parameters**: Temperature, max tokens, and more
- **Connection Testing**: Built-in API connection verification

### 🎯 Atlas-Like Features
- **Context-Aware Assistance**: AI understands what page you're on
- **Task Automation**: Generate JavaScript snippets for page interactions
- **Safety First**: All scripts require user approval before execution
- **Agent Mode**: Semi-autonomous actions with step-by-step confirmation

### 🛠️ Local Tools
- **File Operations**: Read/write files with explicit permissions
- **Shell Commands**: Execute commands with sandboxing and confirmation
- **Script Execution**: Run JavaScript on the current page (user-approved)

### 🔒 Security
- **User Approval Required**: All page modifications need confirmation
- **Interrupt Button**: Global abort for any ongoing AI operations
- **Sandboxed Execution**: No unsanitized inputs to shell
- **Context Isolation**: Secure IPC communication via preload script
- **Activity Logging**: All AI interactions logged to console

## Prerequisites

- **Node.js** 18+ and npm
- **LM Studio** running locally (download from [lmstudio.ai](https://lmstudio.ai))
  - Start LM Studio's local server on port 1234
  - Load your preferred model (e.g., Llama 2, Mistral, deepseekr1 7b)

## Installation

### Option 1: Download Pre-built Binaries (Recommended)

Download the latest release for your platform:

- **Windows**: [Download AI-Browser-Setup.exe](https://github.com/kaduxo/ai-browser/releases/latest)
- **macOS**: build from source with `npm start` (no pre-built macOS binaries yet)
- **Linux**:
  - **Debian/Ubuntu**: [Download .deb package](https://github.com/kaduxo/ai-browser/releases/latest)
  - **Portable**: [Download .zip](https://github.com/kaduxo/ai-browser/releases/latest)

### Option 2: Build from Source

1. **Clone the repository**:
   ```bash
   git clone https://github.com/kaduxo/ai-browser.git
   cd ai-browser
   ```

2. **Install dependencies**:
   ```bash
   npm install
   ```

3. **Build the TypeScript code**:
   ```bash
   npm run build
   ```

4. **Start LM Studio**:
   - Open LM Studio
   - Load a model (e.g., `llama-2-7b-chat`, `mistral-7b-instruct`)
   - Start the local server (default: `http://localhost:1234`)

5. **Launch the application**:
   ```bash
   npm start
   ```

### Option 3: Create Distribution Package

To create distributable packages for your platform:

```bash
npm run make
```

This creates installers and portable versions in the `out/make/` directory. Pushing a `v*` tag triggers `.github/workflows/release.yml`, which creates the GitHub release and uploads the Windows installer + zip and the Linux `.deb` + zip.

## Development

### Project Structure
```
ai-browser/
├── src/
│   ├── main.ts          # Electron main process
│   ├── preload.ts       # Secure IPC bridge
│   ├── renderer.ts      # UI logic and AI integration
│   └── index.html       # Application UI
├── mcp/
│   └── ai-browser-mcp.py # Stdio MCP server for the 19 agent tools
├── tests/
│   └── test_mcp.py      # Stdlib unittest suite for the MCP server
├── dist/                # Compiled JavaScript (auto-generated)
├── package.json
├── tsconfig.json
└── README.md
```

### Scripts

- **`npm start`**: Build and run the application
- **`npm run build`**: Compile TypeScript to JavaScript
- **`npm run typecheck`**: Typecheck without emitting (`tsc --noEmit`)
- **`npm run dev`**: Build and run in development mode
- **`npm run watch`**: Watch mode for TypeScript compilation
- **`npm run clean`**: Remove compiled files
- **`npm run test:python`**: Run the MCP server test suite (stdlib unittest,
  no npm install needed)

### Development Tips

1. **Watch Mode**: In one terminal, run `npm run watch` to auto-compile TypeScript
2. **Developer Tools**: Press `Ctrl+Shift+I` (Windows/Linux) or `Cmd+Option+I` (macOS) to open DevTools
3. **Logging**: Check the console for all AI interactions and security events

## Usage

### Basic Navigation
1. Enter a URL in the top navigation bar or type a search query
2. Use back/forward buttons to navigate
3. Click reload to refresh the current page

### AI Chat
1. Type your question in the chat input at the bottom of the sidebar
2. **Use page context**: Checkbox to include current page info
3. **Use selected text**: Checkbox to include highlighted text from the page
4. Press Enter or click Send

### Quick Actions
- **Summarize**: Click the "📄 Summarize" button to get an instant page summary
- **Extract Context**: Click "🔍 Extract" to see current page information

### Agent Mode
1. Enable the "Agent Mode" toggle in the toolbar
2. AI can suggest multi-step actions (e.g., search, navigate, execute scripts)
3. Each action requires your confirmation via a dialog
4. Use the global "⛔ INTERRUPT" button to abort any operation

### Settings (⚙️ Tab)
- **API Endpoint**: LM Studio API URL (default: `http://localhost:1234/v1/chat/completions`)
- **Model Name**: Model identifier (e.g., `local-model`, `llama-2-7b`)
- **Temperature**: Creativity level (0-1, default: 0.7)
- **Max Tokens**: Maximum response length (default: 512)
- **Test Connection**: Verify LM Studio connection

### Local Tools (🛠️ Tab)
- **Read File**: Open a file dialog to read a file's contents
- **Write File**: Save content to a file with a save dialog
- **Execute Script on Page**: Run JavaScript on the current webpage (requires approval)
- **Shell Commands**: Execute terminal commands (requires approval)

## Configuration

### LM Studio Setup

1. **Install LM Studio**: Download from [lmstudio.ai](https://lmstudio.ai)

2. **Download a Model**:
   - Open LM Studio
   - Go to the "Search" tab
   - Download a model (recommended: Mistral 7B Instruct or Llama 2 7B Chat)

3. **Start Local Server**:
   - Go to the "Local Server" tab
   - Select your downloaded model
   - Click "Start Server"
   - Default endpoint: `http://localhost:1234/v1`

4. **Configure AI Browser**:
   - Open AI Browser
   - Go to Settings (⚙️ tab)
   - Verify endpoint: `http://localhost:1234/v1/chat/completions`
   - Set model name to match your loaded model
   - Click "Test Connection" to verify

### Custom Models

If using a different model or API:
1. Update the **API Endpoint** in Settings
2. Set the correct **Model Name**
3. Adjust **Temperature** and **Max Tokens** as needed

### Hermes (gateway host)

The Hermes provider talks to a Hermes Agent gateway's OpenAI-compatible API
server over Tailscale.

- **Base URL**: `http://127.0.0.1:8642/v1` for a local gateway. Across
  machines, use the gateway host's Tailscale address (for example
  `http://<gateway-tailscale-ip>:8642/v1`); the API server binds that address
  only and is not reachable on the LAN or on `0.0.0.0`
- **Model**: `hermes-agent` (default agent). Set a profile name to use
  `/p/<profile>/v1/...` instead
- **API key**: set `API_SERVER_KEY` on the gateway host and paste the same key
  into Settings → Hermes. The app stores it in its own user-data folder
  (encrypted with the OS keystore when available, file mode `0600`), never in
  this repository and never in `localStorage`
- **Where the tools run**: the agent's tools, memory and skills execute on the
  gateway host, not on this laptop. The browser provides the open tab, page
  title/URL and selected text as context, and the agent drives the tabs
  through its own 19 `mcp__user_browser__*` tools (see Remote control below).
  Its tool calls stream back into the chat as the live **Agent activity**
  timeline (gateway SSE `hermes.tool.progress` events)
- **Chat requests** are made from the Electron main process (the renderer has
  no network access to the gateway and never sees the key), with a 180 second
  timeout and an interrupt button that aborts the in-flight request

### Remote control (Phase 2)

The app exposes a small authenticated HTTP API on the laptop's Tailscale
address so the Hermes agent on the gateway host can act on the open tabs
through its own MCP tools. The bundled `mcp/ai-browser-mcp.py` server exposes
19 tools (`mcp__user_browser__navigate`, `read_page`, `snapshot`, `click`,
`type`, `press_key`, `scroll`, `wait_for`, `hover`, `highlight`, `find`,
`select_option`, `screenshot`, `console`, `network`, `upload_file`,
`run_script`, `search`, `tabs`) that all forward to `POST /v1/tool`.

- Listener: `http://127.0.0.1:8643` by default; set `AI_BROWSER_REMOTE_HOST`
  to this laptop's Tailscale address (or another interface IP) and
  `AI_BROWSER_REMOTE_PORT` to change the port
- Auth: `Authorization: Bearer <token>`; the token is generated on first start
  and stored in `userData/remote-token.json` (mode `0600`), never in this repo
- `GET /v1/page` — `{url, title, content}` of the open tab
- `POST /v1/navigate` `{url}` — navigate the open tab (same URL normalization
  as the address bar)
- `POST /v1/script` `{script}` — always asks the user to confirm in a dialog
  before running the script in the page
- Single instance: launching the app again focuses the existing window

### Agent capabilities

- **Permission tiers**: every page tool goes through one permission layer in
  the main process. `read_only` (`snapshot`, `read_page`, `wait_for`, `scroll`,
  `hover`, `highlight`, `screenshot`, `find`, `console`, `network`, `tabs list`)
  runs without a dialog; `state_changing` (`click`, `type`, `press_key`,
  `navigate`, `search`, `go_back`, `go_forward`, `reload`, `select_option`,
  `tabs new/select/close`) asks for native approval unless auto-approve is on;
  `sensitive` (`script`, `upload_file`) always asks.
- **Persistent permission rules**: an approval remembered for the session can
  be saved for a `(tool, host)` pair. Rules live in
  `userData/permission-rules.json` (mode `0600`), are consulted before any
  dialog on later calls (audit decision `rule`), and are listed with a
  **Revoke** button in the **Activity** panel ("Allowed actions").
- **Audit log**: every decision (`auto`, `allowed`, `denied`, `rule`,
  `approval_timeout`) is appended to `userData/audit-log.jsonl` (mode `0600`,
  rotated to `audit-log.jsonl.1` at 2 MB). Typed text and secret-looking
  fields are redacted before writing.
- **Multi-tab**: `window.electronAPI.tabs` (`list`, `create`, `close`,
  `select`, `move`, `reopen`, `onUpdated`) drives tabs backed by
  `WebContentsView`. Every page tool accepts an optional `tabId` (defaults to
  the active tab); the `tabs` tool (`{"op":"list"|"new"|"select"|"close"}`)
  lets the agent manage tabs. Element refs (`e1`, `e2`, …) are per tab and
  come from a snapshot on it.
- **Structured action loop**: in agent mode the model replies with a fenced
  `action` block holding one JSON action object or an array; the renderer runs
  them through `page.runAction`, feeds the JSON results back, and repeats
  until the model answers or the step budget runs out. Legacy `[ACTION:...]`
  tokens still work.
- **Streaming replies**: the Hermes provider streams `/chat/completions` (SSE)
  through the `hermes-chat-stream` IPC channel; text deltas render live in the
  assistant bubble and `hermes-abort` cancels the in-flight request.
- **Saved conversations**: the chat sidebar has **New** and **History**.
  Transcripts are stored one JSON file per conversation under
  `userData/conversations/` (id `c<epochms>`, last 200 messages, title ≤ 80
  chars, files mode `0600`, ids validated against `^[A-Za-z0-9_-]{1,64}$`).
- **Activity log**: the **Activity** button shows the tail of the audit log
  (`page.auditTail()`, last 100 lines) as plain text rows.

### Agent tools (19)

All tools are callable from the MCP server in [`mcp/`](#mcp-server) or through
the app's `POST /v1/tool` endpoint.

| Tool | What it does |
|------|--------------|
| `snapshot` | Accessibility/DOM snapshot: URL, title, snapshot id, numbered refs (`e1`, `e2`, …) and visible text |
| `click` | Click by snapshot ref, CSS selector or visible text |
| `type` | Type into an input/textarea/contenteditable (optional clear/submit) |
| `press_key` | Send a key press (Enter, Tab, Escape, arrows, single character) |
| `scroll` | Scroll up/down/top/bottom or an element into view |
| `wait_for` | Wait for text, text to disappear, a selector, or a URL substring |
| `navigate` | Go to a URL; returns the final URL and title |
| `search` | Web search in the tab (DuckDuckGo results) |
| `read_page` | URL, title and visible text of the tab |
| `run_script` | Run JavaScript in the page (always asks for approval) |
| `highlight` | Briefly outline an element |
| `hover` | Hover an element |
| `select_option` | Pick an option in a `<select>` by value |
| `tabs` | List, open, close or select tabs |
| `screenshot` | Save a PNG of the viewport, or clip to a snapshot ref (+16 px margin); returns path, size and pixel dimensions |
| `find` | Find visible text (case-insensitive) or CSS selector matches with tag, text and refs |
| `console` | Read the tab's last 200 console messages (`level`, `text`, `timestamp`); `clear: true` empties the buffer |
| `network` | Read the tab's last 100 network requests (newest first): method, URL, status, resource type, optional URL substring filter |
| `upload_file` | Attach a local file (absolute path, max 10 MB) to a `<input type=file>` identified by a snapshot ref; always asks for approval |

- **Auto-handled JS dialogs**: `alert`, `confirm` and `prompt` raised by a page
  never block the agent. They are resolved automatically (accept, with `prompt`
  answered by its default value) and reported in the `dialogs` field of the
  tool result (and in the Activity log).
- **Iframe / shadow-DOM snapshots**: `snapshot` and `find` walk open shadow
  roots and same-origin frames up to 3 levels deep, so web components and
  embedded frames are reachable with the same refs.

### Remote control modes

- **Read-only mode**: `readonly` in `userData/remote-config.json` (or
  `AI_BROWSER_REMOTE_READONLY=1` in the environment, which always wins) rejects
  every remote call whose tier is not `read_only` with
  `{error: {code: "read_only_mode"}}`.
- **Enable toggle**: `enabled` in the same file switches the listener on and
  off without restarting the app; the Settings → Remote control card exposes
  both switches plus the current host/port.
- **Token rotation**: Settings → Remote control → **Rotate token** writes a new
  token to `userData/remote-token.json` (mode `0600`) and invalidates the old
  one immediately. The token is never printed in logs or stored in this repo.
- **Rate limit**: 120 remote requests per rolling 60 s window, then HTTP 429
  `{error: "rate_limited"}`.
- Endpoints: `GET /v1/page`, `POST /v1/navigate`, `POST /v1/script` and
  `POST /v1/tool` (`{"tool": ..., "args": {...}}`, response envelope
  `{ok, data?, error?: {code, message}, snapshotId, dialogs}`).

### Session, tabs, shortcuts and themes

- **Session restore**: tab URL list (http/https only, max 20) and the active
  index are written to `userData/session.json` (mode `0600`), debounced 500 ms
  after every tab change. On startup those tabs are reopened; set
  `AI_BROWSER_NO_RESTORE=1` to always start from a single blank tab.
- **Keyboard shortcuts** (main-process level, so they work while focus is
  inside a page):
  - `Ctrl/Cmd+T` — new blank tab
  - `Ctrl/Cmd+W` — close active tab
  - `Ctrl/Cmd+Shift+T` — reopen last closed tab (stack of 20 http/https URLs)
  - `Ctrl/Cmd+L` — focus the URL bar
  - `Ctrl/Cmd+R` or `F5` — reload active tab
- **Tab strip**: favicons per tab (http/https/data only, fallback letter dot),
  ellipsized titles with full-title tooltips, middle-click to close,
  drag-and-drop reorder (`tab-move`), active pill highlight and an end `+`
  button.
- **Themes**: `midnight` (default), `aurora`, `daylight`, `solar` and `amoled`,
  selected in Settings → Appearance, remembered in `localStorage` under
  `ai-theme`. Everything is CSS custom properties, so switching is instant;
  `prefers-reduced-motion` disables animations.
- **Sidebar**: collapse with the toolbar toggle (`ai-sidebar-collapsed`) and
  drag the resizer to 300–640 px (`ai-sidebar-width`); the main process clamps
  the WebContentsView bounds via `layout-set`.

### MCP server

`mcp/ai-browser-mcp.py` is a dependency-free (Python 3, stdlib only) stdio MCP
server that forwards each MCP tool to the app's `POST /v1/tool` endpoint. It
exposes the 19 tools above and needs no packages installed.

Configuration is via environment variables:

| Variable | Meaning |
|----------|---------|
| `AI_BROWSER_REMOTE_URL` | Base URL of the app's remote API (default `http://127.0.0.1:8643`; use the browser host's address when it runs on another machine) |
| `AI_BROWSER_REMOTE_TOKEN_FILE` | Path to the bearer token file (default `~/.ai-browser-token`); copy the token from the app's `userData/remote-token.json` (mode `0600`) |
| `AI_BROWSER_REMOTE_TOKEN` | Token inline; overrides the token file |

Example MCP client entry:

```json
{
  "mcpServers": {
    "ai-browser": {
      "command": "python3",
      "args": ["/path/to/ai-browser/mcp/ai-browser-mcp.py"],
      "env": {
        "AI_BROWSER_REMOTE_URL": "http://127.0.0.1:8643",
        "AI_BROWSER_REMOTE_TOKEN_FILE": "/home/you/.ai-browser-token"
      }
    }
  }
}
```

### Tests

The MCP server has a stdlib-only test suite (`tests/test_mcp.py`): it starts a
mock remote API on an ephemeral port, writes a temporary token file, launches
the server as a subprocess and drives `initialize`, `tools/list` and
`tools/call` (tabs formatting, screenshot formatting, tool and HTTP errors,
Bearer auth, clean shutdown).

```bash
python3 -m unittest discover -s tests -v
# or
npm run test:python
```

CI runs the same command in the `python-tests` job alongside the Node build
matrix.

## Examples

### Example 1: Summarize a News Article
1. Navigate to a news website
2. Click "📄 Summarize"
3. Get an instant AI-generated summary

### Example 2: Context-Aware Research
1. Open a Wikipedia page
2. Select interesting text
3. Enable "Use selected text" checkbox
4. Ask: "Explain this concept in simpler terms"

### Example 3: Form Automation (Agent Mode)
1. Navigate to a form page
2. Enable Agent Mode
3. Tell AI: "Fill the name field with John Doe"
4. AI generates a script: `document.querySelector('#name').value = 'John Doe'`
5. Approve the script to execute it

### Example 4: Web Research Chain
1. Enable Agent Mode
2. Ask: "Research the latest news about AI and navigate to a relevant article"
3. AI suggests: `[ACTION:search:latest AI news]`
4. Confirm the action
5. AI generates a Google search and suggests navigation
6. Approve to navigate to a result

## Security Considerations

### Built-in Safety Features
- ✅ All file operations use native dialogs
- ✅ Shell commands require explicit user confirmation
- ✅ Page scripts display before execution
- ✅ Agent actions show details before approval
- ✅ Context isolation prevents direct Node.js access from renderer
- ✅ Sandboxed browser view for web content

### Best Practices
- ⚠️ Review all generated scripts before approving
- ⚠️ Be cautious with shell commands in Agent Mode
- ⚠️ Only use trusted LM Studio models
- ⚠️ Keep LM Studio and AI Browser updated

### What AI Cannot Do
- ❌ Execute scripts without user approval
- ❌ Access files without dialog confirmation
- ❌ Run shell commands without confirmation
- ❌ Modify system settings
- ❌ Access network beyond approved API calls

## Troubleshooting

### LM Studio Connection Issues
**Problem**: "Connection failed" error

**Solutions**:
1. Verify LM Studio is running and server is started
2. Check the API endpoint in Settings (default: `http://localhost:1234/v1/chat/completions`)
3. Ensure firewall allows localhost connections
4. Try loading a different model in LM Studio

### Blank Browser View
**Problem**: BrowserView not showing content

**Solutions**:
1. Enter a URL in the navigation bar
2. Check console for errors (DevTools)
3. Restart the application

### AI Not Responding
**Problem**: AI messages timeout or hang

**Solutions**:
1. Click the "⛔ INTERRUPT" button
2. Reduce Max Tokens in Settings
3. Check LM Studio model is loaded and active
4. Verify your model supports chat completion format

### Script Execution Fails
**Problem**: "Script execution failed" error

**Solutions**:
1. Ensure the page has finished loading
2. Check the JavaScript syntax
3. Verify the script targets valid DOM elements
4. Try simpler scripts first (e.g., `alert('test')`)

## Extending the Application

### Adding New Tools
1. Add IPC handler in `src/main.ts`
2. Expose via preload in `src/preload.ts`
3. Add UI controls in `src/index.html`
4. Implement logic in `src/renderer.ts`

### Custom AI Prompts
Modify the prompt templates in `src/renderer.ts`:
- `buildContextPrompt()`: Customize context injection
- `summarizePage()`: Change summarization prompt
- `handleAgentResponse()`: Add new agent action patterns

### Styling
- Edit CSS in `src/index.html`
- Tailwind CSS is loaded via CDN
- Modify color schemes and layouts as needed

## Roadmap

- [X] Bookmark management
- [ ] History tracking
- [X] Multiple tabs support
- [ ] Custom prompt templates
- [ ] Plugin system for extensions
- [X] Dark mode
- [ ] Keyboard shortcuts customization
- [ ] Export chat history
- [ ] Cloud LLM support (OpenAI, Anthropic)

## License

MIT License - see LICENSE file for details

## Contributing

We love contributions! 🎉 Please read our [Contributing Guide](CONTRIBUTING.md) to get started.

### Quick Start for Contributors

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Make your changes
4. Test thoroughly (see [Development](#development))
5. Commit your changes (`git commit -m 'Add amazing feature'`)
6. Push to the branch (`git push origin feature/amazing-feature`)
7. Open a Pull Request

### Community Guidelines

- Read our [Code of Conduct](CODE_OF_CONDUCT.md)
- Check [existing issues](https://github.com/kaduxo/ai-browser/issues) before creating new ones
- Use our [issue templates](.github/ISSUE_TEMPLATE/) for bug reports and feature requests
- Follow our [PR template](.github/pull_request_template.md) when submitting changes

### Development Resources

- [Contributing Guide](CONTRIBUTING.md) - Development setup and PR process
- [Security Policy](SECURITY.md) - Reporting vulnerabilities
- [Changelog](CHANGELOG.md) - Release history

## Support

### Getting Help

- 📖 **Documentation**: Check our [guides and documentation](https://github.com/kaduxo/ai-browser#readme)
- 🐛 **Bug Reports**: [Open an issue](https://github.com/kaduxo/ai-browser/issues/new?template=bug_report.md)
- 💡 **Feature Requests**: [Suggest a feature](https://github.com/kaduxo/ai-browser/issues/new?template=feature_request.md)
- 💬 **Discussions**: [Join the conversation](https://github.com/kaduxo/ai-browser/discussions)
- 🔒 **Security Issues**: See [SECURITY.md](SECURITY.md) for reporting vulnerabilities

### Community

- ⭐ Star the project to show your support
- 👀 Watch for updates and releases
- 🍴 Fork to contribute your own changes
- 📢 Share with others who might find it useful

## Credits

Built with:
- [Electron](https://www.electronjs.org/) - Desktop app framework
- [TypeScript](https://www.typescriptlang.org/) - Type-safe JavaScript
- [Tailwind CSS](https://tailwindcss.com/) - Utility-first CSS
- [LM Studio](https://lmstudio.ai/) - Local LLM runtime

---

**Note**: This application runs entirely locally and does not send data to external servers (except for web navigation). All AI processing happens through your local LM Studio instance. You can also connect it with your favorite API, i have test it with Anthropic API and it works well.

Kaduxo Built with ❤️ for the AI community

## Support

Optional — never required. If this project helps you:

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/Q1K124VQFX)