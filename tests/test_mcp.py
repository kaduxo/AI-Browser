#!/usr/bin/env python3
"""End-to-end tests for mcp/ai-browser-mcp.py (stdlib unittest only).

A threaded mock of the app's remote API runs on an ephemeral port. The MCP
stdio server is launched as a subprocess with AI_BROWSER_REMOTE_URL /
AI_BROWSER_REMOTE_TOKEN_FILE pointing at the mock and a temp token file, then
driven over stdin/stdout with JSON-RPC.

Run: python3 -m unittest discover -s tests -v
"""
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import re
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER_SCRIPT = os.path.join(ROOT, "mcp", "ai-browser-mcp.py")
TOKEN = "unit-test-token-0123456789"
STARTUP_TIMEOUT = 15


class MockRemote(BaseHTTPRequestHandler):
    """Minimal stand-in for the AI Browser remote API (POST /v1/tool)."""

    requests = []
    expected_token = TOKEN
    lock = threading.Lock()

    def log_message(self, *args):  # keep test output quiet
        pass

    def _reply(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        with self.lock:
            self.requests.append(
                {
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "body": body,
                }
            )
        if self.path != "/v1/tool":
            self._reply(404, {"error": {"code": "not_found", "message": self.path}})
            return
        if self.headers.get("Authorization") != "Bearer " + self.expected_token:
            self._reply(401, {"error": {"code": "unauthorized", "message": "invalid token"}})
            return
        tool = body.get("tool")
        args = body.get("args") or {}
        if tool == "click":
            self._reply(
                200,
                {
                    "ok": False,
                    "error": {"code": "permission_denied", "message": "User denied the action"},
                    "snapshotId": None,
                    "dialogs": [],
                },
            )
            return
        if tool == "type" and args.get("selector") == "#http-error":
            self._reply(500, {"error": {"code": "internal", "message": "boom"}})
            return
        if tool == "script":
            self._reply(
                200,
                {
                    "ok": True,
                    "data": {"result": 2, "tabId": args.get("tabId") or "t1"},
                    "snapshotId": None,
                    "dialogs": [],
                },
            )
            return
        if tool == "tabs":
            env = {
                "ok": True,
                "data": {
                    "tabs": [
                        {
                            "id": "t1",
                            "title": "Example Domain",
                            "url": "https://example.com/",
                            "active": True,
                        },
                        {
                            "id": "t2",
                            "title": 'Second "Quoted"',
                            "url": "https://example.org/",
                            "active": False,
                        },
                    ],
                    "activeTabId": "t1",
                },
                "snapshotId": None,
                "dialogs": [],
            }
            if args.get("op") == "new":
                env["data"]["tabId"] = "t3"
            self._reply(200, env)
            return
        if tool == "screenshot":
            self._reply(
                200,
                {
                    "ok": True,
                    "data": {
                        "path": "/tmp/ai-browser-shot.png",
                        "bytes": 2048,
                        "width": 800,
                        "height": 600,
                        "tabId": "t1",
                    },
                    "snapshotId": None,
                    "dialogs": [],
                },
            )
            return
        self._reply(
            200,
            {
                "ok": True,
                "data": {"tool": tool, "args": args},
                "snapshotId": "s1",
                "dialogs": [],
            },
        )


class McpClient:
    """Drives the stdio MCP server subprocess."""

    def __init__(self, proc):
        self.proc = proc
        self._lines = queue.Queue()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self):
        try:
            for line in self.proc.stdout:
                line = line.strip()
                if line:
                    self._lines.put(line)
        except Exception:
            pass
        finally:
            self._lines.put(None)

    def join(self, timeout=5):
        self._reader.join(timeout=timeout)

    def send(self, msg):
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    def recv(self, timeout=STARTUP_TIMEOUT):
        item = self._lines.get(timeout=timeout)
        if item is None:
            raise AssertionError("MCP server closed stdout before replying")
        return json.loads(item)

    def request(self, mid, method, params=None):
        msg = {"jsonrpc": "2.0", "id": mid, "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)
        for _ in range(10):
            resp = self.recv()
            if resp.get("id") == mid:
                return resp
        raise AssertionError(f"no response for id {mid}")

    def call_tool(self, mid, name, arguments=None):
        return self.request(mid, "tools/call", {"name": name, "arguments": arguments or {}})


def result_text(resp):
    result = resp.get("result") or {}
    return "\n".join(part.get("text", "") for part in result.get("content") or [])


class McpServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix="ai-browser-mcp-test-")
        cls.token_file = os.path.join(cls.tmpdir, "token.txt")
        with open(cls.token_file, "w", encoding="utf-8") as fh:
            fh.write(TOKEN + "\n")
        os.chmod(cls.token_file, 0o600)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), MockRemote)
        cls.server.daemon_threads = True
        cls.port = cls.server.server_address[1]
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=5)
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        MockRemote.requests.clear()
        env = os.environ.copy()
        env.pop("AI_BROWSER_REMOTE_TOKEN", None)
        env["AI_BROWSER_REMOTE_URL"] = f"http://127.0.0.1:{self.port}"
        env["AI_BROWSER_REMOTE_TOKEN_FILE"] = self.token_file
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        self._counter = getattr(self, "_counter", 0) + 1
        self.stderr_path = os.path.join(self.tmpdir, f"stderr-{self.id()}.{self._counter}.log")
        self._stderr_fh = open(self.stderr_path, "w", encoding="utf-8")
        self.proc = subprocess.Popen(
            [sys.executable, "-u", SERVER_SCRIPT],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._stderr_fh,
            cwd=ROOT,
            env=env,
            text=True,
            bufsize=1,
        )
        self.client = McpClient(self.proc)

    def tearDown(self):
        if self.proc.poll() is None:
            try:
                self.proc.stdin.close()
            except Exception:
                pass
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=5)
        # The stdout reader thread ends at EOF once the child has exited.
        self.client.join(timeout=5)
        try:
            self.proc.stdout.close()
        except Exception:
            pass
        try:
            self._stderr_fh.close()
        except Exception:
            pass

    def _stderr(self):
        try:
            self._stderr_fh.flush()
            with open(self.stderr_path, "r", encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except Exception:
            return ""

    # --- protocol ---------------------------------------------------------

    def test_initialize_reports_server_info(self):
        resp = self.client.request(1, "initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "unittest", "version": "1.0"},
        })
        self.assertNotIn("error", resp, self._stderr())
        info = resp["result"]["serverInfo"]
        self.assertEqual(info["name"], "ai-browser")
        self.assertTrue(info["version"])
        self.assertIn("tools", resp["result"]["capabilities"])

    def test_tools_list_returns_19_tools(self):
        resp = self.client.request(2, "tools/list", {})
        tools = resp["result"]["tools"]
        names = [t["name"] for t in tools]
        self.assertEqual(len(tools), 19, names)
        self.assertEqual(len(set(names)), 19, "duplicate tool names")
        for required in ("tabs", "screenshot", "upload_file", "snapshot", "find", "console", "network"):
            self.assertIn(required, names)
        for tool in tools:
            self.assertTrue(tool.get("description"), tool["name"])
            self.assertEqual(tool.get("inputSchema", {}).get("type"), "object", tool["name"])

    # --- tools/call -------------------------------------------------------

    def test_tools_call_tabs_list_is_formatted(self):
        resp = self.client.call_tool(3, "tabs", {"op": "list"})
        result = resp["result"]
        self.assertFalse(result.get("isError"), result_text(resp))
        text = result_text(resp)
        lines = text.splitlines()
        self.assertEqual(lines[0], '[active] t1 "Example Domain" https://example.com/')
        self.assertEqual(lines[1], "t2 \"Second 'Quoted'\" https://example.org/")
        self.assertEqual(MockRemote.requests[-1]["body"]["tool"], "tabs")
        self.assertEqual(MockRemote.requests[-1]["body"]["args"], {"op": "list"})

    def test_tools_call_tabs_new_reports_tab_id(self):
        resp = self.client.call_tool(4, "tabs", {"op": "new", "url": "https://example.net/"})
        text = result_text(resp)
        self.assertFalse(resp["result"].get("isError"))
        self.assertIn("new tab: t3", text)
        self.assertEqual(
            MockRemote.requests[-1]["body"]["args"],
            {"op": "new", "url": "https://example.net/"},
        )

    def test_tools_call_screenshot_is_formatted(self):
        resp = self.client.call_tool(5, "screenshot", {})
        text = result_text(resp)
        self.assertFalse(resp["result"].get("isError"))
        self.assertIn("Screenshot saved: /tmp/ai-browser-shot.png (800x600, 2048 bytes)", text)
        self.assertIn("tabId=t1", text)

    def test_tools_call_tool_error_surfaces_text(self):
        resp = self.client.call_tool(6, "click", {"text": "Buy now"})
        result = resp["result"]
        self.assertTrue(result.get("isError"))
        self.assertEqual(result_text(resp), "permission_denied: User denied the action")

    def test_tools_call_http_error_surfaces_status(self):
        resp = self.client.call_tool(7, "type", {"selector": "#http-error", "text": "x"})
        result = resp["result"]
        self.assertTrue(result.get("isError"))
        text = result_text(resp)
        self.assertIn("HTTP 500", text)
        self.assertIn("internal: boom", text)

    def test_tools_call_unknown_tool_is_error(self):
        resp = self.client.call_tool(8, "not_a_tool", {})
        self.assertTrue(resp["result"].get("isError"))
        self.assertIn("unknown_tool: not_a_tool", result_text(resp))
        self.assertEqual(MockRemote.requests, [])

    def test_run_script_maps_to_script_tool_and_sends_bearer_token(self):
        resp = self.client.call_tool(9, "run_script", {"script": "1 + 1", "tabId": "  "})
        self.assertFalse(resp["result"].get("isError"), result_text(resp))
        # generic formatter echoes the data envelope as JSON
        self.assertEqual(json.loads(resp["result"]["content"][0]["text"]), {"result": 2, "tabId": "t1"})
        sent = MockRemote.requests[-1]
        self.assertEqual(sent["path"], "/v1/tool")
        self.assertEqual(sent["auth"], "Bearer " + TOKEN)
        self.assertEqual(sent["body"]["tool"], "script")
        # blank tabId is dropped before forwarding
        self.assertEqual(sent["body"]["args"], {"script": "1 + 1"})

    def test_tab_id_is_forwarded_when_present(self):
        self.client.call_tool(10, "read_page", {"tabId": " t2 "})
        self.assertEqual(MockRemote.requests[-1]["body"]["args"], {"tabId": "t2"})

    # --- shutdown ---------------------------------------------------------

    def test_clean_shutdown_on_stdin_close(self):
        self.client.request(11, "ping")
        self.proc.stdin.close()
        returncode = self.proc.wait(timeout=STARTUP_TIMEOUT)
        self.assertEqual(returncode, 0, self._stderr())

    def test_no_personal_strings_in_server(self):
        with open(SERVER_SCRIPT, "r", encoding="utf-8") as fh:
            content = fh.read()
        for marker in ("192.168.", "/home/", ".hermes", "@protonmail"):
            self.assertNotIn(marker, content, f"personal string leaked: {marker}")
        self.assertIsNone(
            re.search(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b", content),
            "Tailscale-range IP leaked",
        )


if __name__ == "__main__":
    unittest.main()
