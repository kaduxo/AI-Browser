#!/usr/bin/env python3
"""Minimal stdio MCP server exposing the AI Browser remote-control endpoints.

The AI Browser app listens on its remote-control address (default
http://127.0.0.1:8643) with a bearer token stored in ~/.ai-browser-token
(0600).

Configuration is via environment variables:
  AI_BROWSER_REMOTE_URL         base URL of the app's remote API (for example
                                http://<gateway-ip>:8643 when the browser runs
                                on another machine)
  AI_BROWSER_REMOTE_TOKEN_FILE  path to the bearer token file
                                (default ~/.ai-browser-token)
  AI_BROWSER_REMOTE_TOKEN       token inline; overrides the token file

Every MCP tool maps to the app's shared page action function via
POST /v1/tool {"tool": ..., "args": {...}} whose response envelope is
{ok, data?, error?: {code, message}, snapshotId, dialogs}.
"""
import json
import os
import sys
import urllib.error
import urllib.request

BASE_URL = os.environ.get("AI_BROWSER_REMOTE_URL", "http://127.0.0.1:8643").rstrip("/")
TOKEN_FILE = os.environ.get(
    "AI_BROWSER_REMOTE_TOKEN_FILE", os.path.expanduser("~/.ai-browser-token")
)

DEFAULT_TIMEOUT = 60
TIMEOUTS = {
    "navigate": 60,
    "click": 60,
    "wait_for": 60,
    "script": 160,
    "snapshot": 30,
    "read_page": 30,
    "tabs": 30,
    "screenshot": 30,
    "upload_file": 60,
}


def get_token() -> str:
    env = os.environ.get("AI_BROWSER_REMOTE_TOKEN")
    if env:
        return env.strip()
    with open(TOKEN_FILE, "r", encoding="utf-8") as fh:
        return fh.read().strip()


def post_tool(tool: str, args: dict, timeout: int) -> dict:
    headers = {
        "Authorization": "Bearer " + get_token(),
        "Content-Type": "application/json",
    }
    payload = json.dumps({"tool": tool, "args": args or {}}).encode("utf-8")
    req = urllib.request.Request(
        BASE_URL + "/v1/tool", data=payload, headers=headers, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(body)
            err = parsed.get("error")
            if isinstance(err, dict):
                msg = f"{err.get('code')}: {err.get('message')}"
            else:
                msg = err or body
        except Exception:
            msg = body
        raise RuntimeError(f"HTTP {exc.code}: {msg}")
    except Exception as exc:
        raise RuntimeError(f"request to AI Browser failed: {exc}")
    try:
        return json.loads(body)
    except Exception:
        raise RuntimeError(f"AI Browser returned non-JSON response: {body[:200]}")


# --- tool schemas -----------------------------------------------------------


def _elem_props():
    return {
        "ref": {"type": "string", "description": "Element ref from the last snapshot (e.g. e3)"},
        "selector": {"type": "string", "description": "CSS selector for the element"},
    }


def _tab_props():
    """Optional per-call tab target; omitted means the active tab."""
    return {
        "tabId": {
            "type": "string",
            "description": "Target tab id (defaults to the active tab)",
        }
    }


TOOLS = [
    {
        "name": "snapshot",
        "description": (
            "Take an accessibility/DOM snapshot of the open AI Browser tab. "
            "Returns the page URL, title, snapshot id, numbered element refs (e1, e2, ...) "
            "and visible text. Use the refs with click/type/hover/select_option."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {**_tab_props()},
            "additionalProperties": False,
        },
    },
    {
        "name": "click",
        "description": "Click an element in the page: by snapshot ref, CSS selector, or visible text.",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_elem_props(),
                **_tab_props(),
                "text": {"type": "string", "description": "Match first interactive element containing this text"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "type",
        "description": "Type text into an input/textarea/contenteditable element (ref, selector, or focused element).",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_elem_props(),
                **_tab_props(),
                "text": {"type": "string", "description": "Text to type"},
                "clear": {"type": "boolean", "description": "Clear existing value first"},
                "submit": {"type": "boolean", "description": "Submit the form after typing"},
            },
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "press_key",
        "description": "Send a key press to the page (Enter, Tab, Escape, Backspace, Delete, arrows, PageUp/Down, Home, End, or a single character).",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "key": {"type": "string", "description": "Key name or single character"},
            },
            "required": ["key"],
            "additionalProperties": False,
        },
    },
    {
        "name": "scroll",
        "description": "Scroll the page: up, down (default 600px), top, bottom, or intoView an element.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "direction": {
                    "type": "string",
                    "enum": ["up", "down", "top", "bottom", "intoView"],
                    "description": "Scroll direction (default down)",
                },
                **_elem_props(),
                **_tab_props(),
                "amount": {"type": "number", "description": "Pixels to scroll"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "wait_for",
        "description": "Wait for text to appear/disappear, an element to exist, or the URL to contain a substring.",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "text": {"type": "string", "description": "Wait until this text is present"},
                "textGone": {"type": "string", "description": "Wait until this text is gone"},
                "selector": {"type": "string", "description": "Wait until this selector matches"},
                "urlContains": {"type": "string", "description": "Wait until URL contains this"},
                "timeoutMs": {"type": "number", "description": "Timeout in ms (default 10000, max 30000)"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "navigate",
        "description": "Navigate the user's open AI Browser tab to a URL; returns the final URL and title after load.",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "url": {"type": "string", "description": "URL to open"},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
    {
        "name": "search",
        "description": "Search the web in the open AI Browser tab (navigates to DuckDuckGo results).",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "query": {"type": "string", "description": "Search query"},
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "read_page",
        "description": "Read the currently open AI Browser tab: returns its URL, title and visible text.",
        "inputSchema": {
            "type": "object",
            "properties": {**_tab_props()},
            "additionalProperties": False,
        },
    },
    {
        "name": "run_script",
        "description": (
            "Run a JavaScript snippet in the open AI Browser tab. The user must approve "
            "the script in a dialog on their screen; if they cancel, this reports an error."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "script": {"type": "string", "description": "JavaScript to execute in the page"},
            },
            "required": ["script"],
            "additionalProperties": False,
        },
    },
    {
        "name": "highlight",
        "description": "Briefly outline an element (ref or selector) in red on the page.",
        "inputSchema": {
            "type": "object",
            "properties": {**_elem_props(), **_tab_props()},
            "additionalProperties": False,
        },
    },
    {
        "name": "hover",
        "description": "Hover the mouse over an element (ref or selector).",
        "inputSchema": {
            "type": "object",
            "properties": {**_elem_props(), **_tab_props()},
            "additionalProperties": False,
        },
    },
    {
        "name": "select_option",
        "description": "Select an option in a <select> element by value (ref or selector).",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_elem_props(),
                **_tab_props(),
                "value": {"type": "string", "description": "Option value to select"},
            },
            "required": ["value"],
            "additionalProperties": False,
        },
    },
    {
        "name": "tabs",
        "description": (
            "Manage the AI Browser tabs: list tabs, open a new tab (optional url), "
            "close a tab, or select (focus) a tab. Every other page tool accepts an optional "
            "tabId to target a specific tab (defaults to the active tab)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "op": {
                    "type": "string",
                    "enum": ["list", "new", "close", "select"],
                    "description": "Tab operation",
                },
                "tabId": {
                    "type": "string",
                    "description": "Tab id (required for close/select)",
                },
                "url": {"type": "string", "description": "URL to open for op=new (blank tab if omitted)"},
            },
            "required": ["op"],
            "additionalProperties": False,
        },
    },
    {
        "name": "screenshot",
        "description": (
            "Save a PNG screenshot of the open AI Browser tab and return the saved "
            "file path and size. Without ref it captures the viewport; with a snapshot ref "
            "it clips to that element (+16px margin)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "ref": {"type": "string", "description": "Optional snapshot ref to clip the capture to"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "find",
        "description": (
            "Find content in the open AI Browser tab: by visible text (case-insensitive) or "
            "by CSS selector. Returns matches with tag, text context and refs you can click."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "text": {"type": "string", "description": "Case-insensitive text to search for in visible text"},
                "selector": {"type": "string", "description": "CSS selector to query matches for"},
                "limit": {"type": "number", "description": "Max matches to return (default 20)"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "console",
        "description": (
            "Read the open AI Browser tab's console messages (last 200): level, text, timestamp. "
            "Set clear=true to empty the buffer after reading."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "clear": {"type": "boolean", "description": "Empty the console buffer"},
                "limit": {"type": "number", "description": "Max entries to return"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "network",
        "description": (
            "Read recent network requests of the open AI Browser tab (last 100, newest first): "
            "method, url, status, resource type. Optional filter is a case-insensitive substring on the URL."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "limit": {"type": "number", "description": "Max entries to return"},
                "filter": {"type": "string", "description": "Case-insensitive substring filter on the URL"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "upload_file",
        "description": (
            "Attach a local file to a <input type=file> in the open AI Browser tab. "
            "Requires a snapshot ref for the file input and an existing absolute path (max 10 MB). "
            "Always asks the user for approval in a dialog on their screen."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                **_tab_props(),
                "ref": {"type": "string", "description": "Snapshot ref of the file input element"},
                "path": {"type": "string", "description": "Absolute path of the local file to upload"},
            },
            "required": ["ref", "path"],
            "additionalProperties": False,
        },
    },
]

TOOL_NAMES = [t["name"] for t in TOOLS]
# MCP tool name -> app tool name (the app calls the script runner "script").
REMOTE_TOOL = {"run_script": "script"}


# --- formatting -------------------------------------------------------------


def tool_result(text: str, is_error: bool = False) -> dict:
    result = {"content": [{"type": "text", "text": text}]}
    if is_error:
        result["isError"] = True
    return result


def format_refs(refs) -> str:
    lines = []
    for ref in refs or []:
        if not isinstance(ref, dict):
            continue
        r = ref.get("ref", "?")
        role = ref.get("role", "")
        name = str(ref.get("name", "") or "").replace('"', "'")
        hints = []
        if ref.get("href"):
            hints.append(f"href={ref.get('href')}")
        if ref.get("value"):
            hints.append(f"value={json.dumps(ref.get('value'))}")
        box = ref.get("box")
        if isinstance(box, dict):
            hints.append(
                f"box={box.get('x', 0)},{box.get('y', 0)} {box.get('w', 0)}x{box.get('h', 0)}"
            )
        suffix = (" " + " ".join(hints)) if hints else ""
        lines.append(f'[{r}] {role} "{name}"{suffix}'.rstrip())
    return "\n".join(lines) if lines else "(no refs)"


def format_snapshot(env: dict) -> str:
    data = env.get("data") or {}
    snap_id = data.get("snapshotId") or env.get("snapshotId") or ""
    text = data.get("text", "") or ""
    refs_text = format_refs(data.get("refs"))
    out = (
        f"URL: {data.get('url', '')}\n"
        f"Title: {data.get('title', '')}\n"
        f"Snapshot: {snap_id}\n"
        f"Refs:\n{refs_text}\n\n"
        f"Text:\n{text}"
    )
    total = data.get("textLength")
    if isinstance(total, int) and total > len(text):
        out += f"\n\n[text truncated: {len(text)} of {total} chars]"
    dialogs = env.get("dialogs") or []
    if dialogs:
        out += "\n\nDialogs: " + json.dumps(dialogs)
    return out


def format_read_page(env: dict) -> str:
    data = env.get("data") or {}
    content = data.get("content")
    if content is None:
        content = data.get("text", "")
    out = f"URL: {data.get('url', '')}\nTitle: {data.get('title', '')}\n\n{content}"
    dialogs = env.get("dialogs") or []
    if dialogs:
        out += "\n\nDialogs: " + json.dumps(dialogs)
    return out


def format_tabs(env: dict) -> str:
    """Compact tab list: '[active] t1 "Title" https://...' per line."""
    data = env.get("data") or {}
    tabs = data.get("tabs") or []
    active_id = data.get("activeTabId")
    lines = []
    for tab in tabs:
        if not isinstance(tab, dict):
            continue
        tid = tab.get("id", "?")
        title = str(tab.get("title", "") or "").replace('"', "'")
        url = tab.get("url", "") or ""
        is_active = bool(tab.get("active")) or (active_id is not None and tid == active_id)
        prefix = "[active] " if is_active else ""
        lines.append(f'{prefix}{tid} "{title}" {url}'.rstrip())
    out = "\n".join(lines) if lines else "(no tabs)"
    new_id = data.get("tabId")
    if new_id:
        out += f"\nnew tab: {new_id}"
    dialogs = env.get("dialogs") or []
    if dialogs:
        out += "\n\nDialogs: " + json.dumps(dialogs)
    return out


def _append_dialogs(out: str, env: dict) -> str:
    dialogs = env.get("dialogs") or []
    if dialogs:
        out += "\n\nDialogs: " + json.dumps(dialogs)
    return out


def format_screenshot(env: dict) -> str:
    data = env.get("data") or {}
    path = data.get("path", "") or ""
    size = data.get("bytes")
    width = data.get("width")
    height = data.get("height")
    dims = []
    if width is not None and height is not None:
        dims.append(f"{width}x{height}")
    if size is not None:
        dims.append(f"{size} bytes")
    suffix = (" (" + ", ".join(dims) + ")") if dims else ""
    out = f"Screenshot saved: {path}{suffix}"
    extras = []
    if data.get("tabId"):
        extras.append(f"tabId={data.get('tabId')}")
    if data.get("ref"):
        extras.append(f"ref={data.get('ref')}")
    if extras:
        out += "\n" + " ".join(extras)
    return _append_dialogs(out, env)


def format_find(env: dict) -> str:
    data = env.get("data") or {}
    matches = data.get("matches") or []
    lines = []
    for match in matches:
        if not isinstance(match, dict):
            continue
        tag = match.get("tag", "?") or "?"
        text = str(match.get("text", "") or "").replace('"', "'")
        ref = match.get("ref")
        prefix = f"[{ref}] " if ref else ""
        lines.append(f'{prefix}<{tag}> "{text}"'.rstrip())
    snap_id = data.get("snapshotId") or env.get("snapshotId") or ""
    header = f"Snapshot: {snap_id}" if snap_id else ""
    if data.get("tabId"):
        header = (header + f" tabId={data.get('tabId')}").strip()
    body = "\n".join(lines) if lines else "(no matches)"
    out = (header + "\n" + body) if header else body
    return _append_dialogs(out, env)


def format_console(env: dict) -> str:
    data = env.get("data") or {}
    entries = data.get("entries") or []
    lines = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        level = entry.get("level", "info") or "info"
        text = str(entry.get("text", "") or "")
        lines.append(f"[{level}] {text}".rstrip())
    out = "\n".join(lines) if lines else "(no console messages)"
    return _append_dialogs(out, env)


def format_network(env: dict) -> str:
    data = env.get("data") or {}
    entries = data.get("entries") or []
    lines = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        method = entry.get("method") or "-"
        status = entry.get("status")
        status_str = str(status) if status not in (None, "") else "-"
        rtype = entry.get("resourceType") or "-"
        url = entry.get("url", "") or ""
        lines.append(f"{method} {status_str} {rtype} {url}".rstrip())
    out = "\n".join(lines) if lines else "(no network requests)"
    return _append_dialogs(out, env)


def format_upload_file(env: dict) -> str:
    data = env.get("data") or {}
    out = "upload_file: ok"
    if isinstance(data, dict):
        if data.get("path"):
            out += f" -> {data.get('path')}"
        if data.get("tabId"):
            out += f" (tabId={data.get('tabId')})"
    return _append_dialogs(out, env)


def format_generic(env: dict, tool: str) -> str:
    data = env.get("data")
    if data is None:
        return f"{tool}: ok"
    if isinstance(data, dict):
        if tool == "navigate" and data.get("url"):
            return f"Navigated to {data.get('url')} (title: {data.get('title', '')})"
        if tool == "search" and data.get("url"):
            return f"Searched, now at {data.get('url')} (title: {data.get('title', '')})"
        if tool == "script" and "result" in data:
            return "Script result: " + json.dumps(data.get("result"))
    return json.dumps(data, ensure_ascii=False)


# --- tool dispatch ----------------------------------------------------------


def build_args(name: str, args: dict) -> dict:
    """Keep only the args the app accepts (drop None values).

    tabId is forwarded only when actually provided as a non-empty string.
    """
    out = {k: v for k, v in (args or {}).items() if v is not None}
    if "tabId" in out:
        tid = out["tabId"]
        if isinstance(tid, str) and tid.strip():
            out["tabId"] = tid.strip()
        else:
            out.pop("tabId")
    return out


def run_tool(name: str, args: dict) -> dict:
    if name not in TOOL_NAMES:
        raise RuntimeError(f"unknown_tool: {name}")
    timeout = TIMEOUTS.get(name, DEFAULT_TIMEOUT)
    env = post_tool(REMOTE_TOOL.get(name, name), build_args(name, args), timeout)
    if not isinstance(env, dict):
        raise RuntimeError(f"unexpected response: {env!r}")
    if not env.get("ok"):
        err = env.get("error") or {}
        code = err.get("code", "error") if isinstance(err, dict) else "error"
        message = err.get("message", str(err)) if isinstance(err, dict) else str(err)
        return tool_result(f"{code}: {message}", True)
    if name == "snapshot":
        return tool_result(format_snapshot(env))
    if name == "read_page":
        return tool_result(format_read_page(env))
    if name == "tabs":
        return tool_result(format_tabs(env))
    if name == "screenshot":
        return tool_result(format_screenshot(env))
    if name == "find":
        return tool_result(format_find(env))
    if name == "console":
        return tool_result(format_console(env))
    if name == "network":
        return tool_result(format_network(env))
    if name == "upload_file":
        return tool_result(format_upload_file(env))
    return tool_result(format_generic(env, name))


def handle(msg: dict):
    method = msg.get("method") or ""
    mid = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "protocolVersion": params.get("protocolVersion") or "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "ai-browser", "version": "0.3.0"},
                "instructions": (
                    "Controls the user's open AI Browser tab. snapshot returns numbered "
                    "refs (e1, e2, ...) for click/type/hover/select_option/highlight/upload_file. "
                    "screenshot returns the path of a saved PNG; find searches visible text or a "
                    "CSS selector; console and network read the tab's recent logs/requests. "
                    "upload_file needs a ref for the file input plus an existing absolute path "
                    "and always asks the user for approval. Page JS dialogs are auto-handled "
                    "and reported in the 'dialogs' field of the result. Every page tool accepts "
                    "an optional tabId (defaults to the active tab)."
                ),
            },
        }
    if method.startswith("notifications/"):
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": mid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        try:
            res = run_tool(name, args)
        except Exception as exc:
            res = tool_result(str(exc), True)
        return {"jsonrpc": "2.0", "id": mid, "result": res}
    return {
        "jsonrpc": "2.0",
        "id": mid,
        "error": {"code": -32601, "message": "Method not found"},
    }


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        resp = handle(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
