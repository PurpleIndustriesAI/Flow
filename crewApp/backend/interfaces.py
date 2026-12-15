"""Agent CLIs generated from recorded flows (Flow Interfaces), in the style of CLI Anything.

A flow's HAR becomes one standard library Python CLI per flow: a subcommand per distinct
API endpoint, `describe` (the machine readable manifest), `steps`, JSON output, and a REPL
when it runs with no arguments. A call is only planned unless the caller asks for live, and
anything other than GET or HEAD also needs confirm. Credentials never come from the HAR (it
is redacted); a live call reads them from FLOWCLI_COOKIE and FLOWCLI_HEADERS.

Pure functions over files: the gateway routes and the MCP server both use this module.
"""

from __future__ import annotations

import json
import py_compile
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

D = chr(45)
GENERATOR = "flow interfaces 1"
STATIC_MIME = ("image/", "font/", "text/css", "javascript", "video/", "audio/", "application/font")
STATIC_RESOURCES = {"Image", "Font", "Stylesheet", "Script", "Media", "Manifest", "Ping", "CSPViolationReport"}
STATIC_EXT = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".css", ".js", ".mjs", ".map",
              ".woff", ".woff2", ".ttf", ".otf", ".webp", ".mp4", ".webm")
ANALYTICS = ("google" + D + "analytics.com", "googletagmanager.com", "doubleclick.net", "segment.io",
             "hotjar.com", "clarity.ms", "sentry.io", "nr" + D + "data.net", "newrelic.com",
             "facebook.com/tr", "bat.bing.com", "mixpanel.com", "amplitude.com")
READ_METHODS = ("GET", "HEAD")
SECRET_HEADERS = ("cookie", "authorization", "x" + D + "csrf", "x" + D + "xsrf", "x" + D + "api" + D + "key",
                  "x" + D + "auth", "proxy" + D + "authorization")
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._" + D + "]{0,63}$")
# Zero width, bidi and other invisible characters recorded from pages; they break consoles and docs.
_INVISIBLE = re.compile("[\u00ad\u200b" + D + "\u200f\u2028" + D + "\u202f\u2060" + D + "\u206f\ufeff]")


def interfaces_root(data_root: Path) -> Path:
    return Path(data_root) / "interfaces"


def _snake(text: str) -> str:
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(text))
    text = re.sub(r"[^0-9A-Za-z]+", "_", text).strip("_").lower()
    if text and text[0].isdigit():
        text = "p_" + text
    return text


def _is_variable(segment: str) -> bool:
    if not segment:
        return False
    if segment.isdigit():
        return True
    if re.fullmatch(r"[0-9a-fA-F]{8}" + D + r"?[0-9a-fA-F]{4}" + D + r"?[0-9a-fA-F]{4}" + D +
                    r"?[0-9a-fA-F]{4}" + D + r"?[0-9a-fA-F]{12}", segment):
        return True
    if re.fullmatch(r"[0-9a-fA-F]{16,}", segment):
        return True
    return len(segment) >= 24 and any(c.isdigit() for c in segment) and any(c.isalpha() for c in segment)


def _keep(entry: dict) -> bool:
    request, response = entry.get("request") or {}, entry.get("response") or {}
    method = str(request.get("method", "")).upper()
    url = str(request.get("url", ""))
    if method in ("OPTIONS", "CONNECT", "TRACE") or not url.startswith(("http://", "https://")):
        return False
    status = response.get("status") or 0
    if isinstance(status, int) and 300 <= status < 400:
        return False
    mime = str((response.get("content") or {}).get("mimeType", "")).lower()
    if any(m in mime for m in STATIC_MIME) or entry.get("_resourceType") in STATIC_RESOURCES:
        return False
    parts = urlsplit(url)
    if parts.path.lower().endswith(STATIC_EXT) and method in READ_METHODS:
        return False
    host_path = (parts.hostname or "") + parts.path
    if any(a in host_path for a in ANALYTICS):
        return False
    # A plain page load (HTML document) is navigation, not an API the agent should call.
    return not (method in READ_METHODS and "html" in mime)


def _template(path: str) -> tuple[str, list[dict]]:
    segments, params, out = path.split("/"), [], []
    for index, segment in enumerate(segments):
        if _is_variable(segment):
            base = _snake(segments[index - 1]) if index and not _is_variable(segments[index - 1]) else ""
            name = (base + "_id") if base else f"id{len(params) + 1}"
            while any(p["name"] == name for p in params):
                name += "_x"
            params.append({"name": name, "index": index})
            out.append("{" + name + "}")
        else:
            out.append(segment)
    return "/".join(out), params


def _command_name(method: str, path: str, taken: set[str]) -> str:
    words = [s for s in path.split("/") if s and not s.startswith("{") and s not in ("_", "api", "v1", "v2", "v3")]
    base = _snake("_".join(words[-2:])) if len(words) > 1 and len(words[-1]) <= 3 else _snake(words[-1] if words else "root")
    base = base or "root"
    for candidate in (base, method.lower() + "_" + base, method.lower() + "_" + _snake("_".join(words)) or "root"):
        if candidate not in taken and candidate not in ("describe", "steps", "help"):
            return candidate
    n = 2
    while f"{base}_{n}" in taken:
        n += 1
    return f"{base}_{n}"


def _body_shape(post: dict | None) -> dict:
    if not isinstance(post, dict):
        return {"mime": "", "fields": [], "captured": False}
    mime = str(post.get("mimeType", ""))
    fields: list[str] = []
    text = post.get("text")
    if isinstance(post.get("params"), list):
        fields = [str(p.get("name")) for p in post["params"] if isinstance(p, dict) and p.get("name")]
    elif isinstance(text, str) and "json" in mime:
        try:
            value = json.loads(text)
            if isinstance(value, dict):
                fields = [str(k) for k in value]
        except ValueError:
            pass
    elif isinstance(text, str) and "x" + D + "www" + D + "form" in mime:
        fields = [k for k, _ in parse_qsl(text)]
    return {"mime": mime, "fields": fields[:50], "captured": isinstance(text, str) or bool(fields)}


def endpoints_from_entries(entries: list[dict]) -> list[dict]:
    """Group kept HAR entries into commands by (method, scheme, host, path template)."""
    groups: dict[tuple, dict] = {}
    for entry in entries:
        if not isinstance(entry, dict) or not _keep(entry):
            continue
        request, response = entry["request"], entry.get("response") or {}
        method = str(request["method"]).upper()
        parts = urlsplit(str(request["url"]))
        path_template, path_params = _template(parts.path or "/")
        key = (method, parts.scheme, (parts.netloc or "").lower(), path_template)
        group = groups.setdefault(key, {
            "method": method, "scheme": parts.scheme, "host": (parts.netloc or "").lower(),
            "path": path_template, "path_params": path_params, "query": {}, "statuses": set(),
            "seen": 0, "body": _body_shape(request.get("postData")), "response_mime": "",
            "headers": set(),
        })
        group["seen"] += 1
        for name, _ in parse_qsl(parts.query, keep_blank_values=True):
            group["query"].setdefault(name, _snake(name) or "q")
        if isinstance(response.get("status"), int):
            group["statuses"].add(response["status"])
        mime = str((response.get("content") or {}).get("mimeType", ""))
        group["response_mime"] = group["response_mime"] or mime.split(";")[0]
        for header in request.get("headers") or []:
            name = str((header or {}).get("name", "")).lower()
            if name and not name.startswith(":"):
                group["headers"].add(name)
    commands, taken = [], set()
    for group in sorted(groups.values(), key=lambda g: (g["host"], g["path"], g["method"])):
        name = _command_name(group["method"], group["path"], taken)
        taken.add(name)
        options, query = set(), []
        for raw, option in group["query"].items():
            while option in options or option in ("json", "live", "confirm", "body", "timeout") or \
                    any(p["name"] == option for p in group["path_params"]):
                option += "_q"
            options.add(option)
            query.append({"name": raw, "option": option})
        risk = "read" if group["method"] in READ_METHODS else "write"
        statuses = sorted(group["statuses"])
        commands.append({
            "name": name, "method": group["method"], "scheme": group["scheme"], "host": group["host"],
            "path": group["path"], "path_params": group["path_params"], "query": query,
            "body": group["body"], "risk": risk, "seen": group["seen"], "statuses": statuses,
            "response_mime": group["response_mime"],
            "auth_headers": sorted(h for h in group["headers"] if h.startswith(SECRET_HEADERS)),
            "summary": f"{group['method']} {group['path']} on {group['host']} ({risk}, seen {group['seen']}x"
                       + (f", {group['response_mime']}" if group["response_mime"] else "") + ")",
        })
    return commands


def load_har_entries(session_dir: Path) -> list[dict]:
    har_path = Path(session_dir) / "network.har"
    if har_path.is_file():
        try:
            return list((json.loads(har_path.read_text(encoding="utf-8")).get("log") or {}).get("entries") or [])
        except (OSError, ValueError):
            pass
    entries, live = [], Path(session_dir) / ("har" + D + "entries.jsonl")
    if live.is_file():
        for line in live.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            entries.append(record.get("entry", record) if isinstance(record, dict) else record)
    return entries


def _read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def build_manifest(flow_id: str, session_dir: Path) -> dict:
    session = _read_json(Path(session_dir) / "session.json", {})
    flow = _read_json(Path(session_dir) / "flow.json", {})
    title = str(flow.get("title") or session.get("title") or session.get("name") or f"Flow {flow_id[:8]}")[:160]
    commands = endpoints_from_entries(load_har_entries(session_dir))
    fidelity = session.get("fidelity")
    fidelity_level = int(re.sub(r"\D", "", str(fidelity)) or 0) if fidelity is not None else 0
    warnings = []
    if not commands:
        warnings.append("No API requests were found in this flow's HAR. Record again with a browser attached.")
    if fidelity_level and fidelity_level < 10 and any(c["risk"] == "write" for c in commands):
        warnings.append(f"Recorded at CF {fidelity_level}: request bodies were not captured, so write commands "
                        "need a body from the caller. Record at CF 10 to capture redacted bodies.")
    slug = _snake(title)[:40] or flow_id[:8]
    return {
        "schema": 1, "id": flow_id, "name": "flowcli_" + slug, "title": title, "flow_id": flow_id,
        "generator": GENERATOR, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fidelity": fidelity, "hosts": sorted({c["host"] for c in commands}), "commands": commands,
        "steps": [_INVISIBLE.sub("", str(s.get("summary", "")))[:200] for s in (flow.get("steps") or [])][:80],
        "auth": {"env": ["FLOWCLI_COOKIE", "FLOWCLI_HEADERS"],
                 "headers": sorted({h for c in commands for h in c["auth_headers"]})},
        "warnings": warnings,
    }


CLI_TEMPLATE = r'''#!/usr/bin/env python3
"""__TITLE__: agent CLI generated by Flow from a recorded flow. No arguments opens a REPL."""
import argparse
import json
import os
import shlex
import sys
import urllib.error
import urllib.parse
import urllib.request

MANIFEST = json.loads(__MANIFEST__)
D = chr(45)
READ = ("GET", "HEAD")
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")


def parser():
    p = argparse.ArgumentParser(prog=MANIFEST["name"], description=MANIFEST["title"] +
                                ". Requests are planned only; add live to send. Writes also need confirm.")
    p.add_argument(D * 2 + "json", action="store_true", help="print JSON")
    sub = p.add_subparsers(dest="command", metavar="command")
    sub.add_parser("describe", help="machine readable manifest for agents")
    sub.add_parser("steps", help="the recorded steps of the flow")
    for c in MANIFEST["commands"]:
        sp = sub.add_parser(c["name"], help=c["summary"])
        for pp in c["path_params"]:
            sp.add_argument(D * 2 + pp["name"], dest="p_" + pp["name"], required=True, help="path value")
        for q in c["query"]:
            sp.add_argument(D * 2 + q["option"], dest="q_" + q["option"], help="query " + q["name"])
        if c["method"] not in READ:
            fields = ", ".join(c["body"]["fields"]) or "not captured"
            sp.add_argument(D * 2 + "body", help="request body text (" + (c["body"]["mime"] or "any") + "; fields: " + fields + ")")
        sp.add_argument(D * 2 + "live", action="store_true", help="send the request (default: plan only)")
        sp.add_argument(D * 2 + "confirm", action="store_true", help="required with live for a write request")
        sp.add_argument(D * 2 + "timeout", type=float, default=30.0, help="seconds")
    return p


def plan(c, ns):
    path = c["path"]
    for pp in c["path_params"]:
        path = path.replace("{" + pp["name"] + "}", urllib.parse.quote(str(getattr(ns, "p_" + pp["name"])), safe=""))
    query = [(q["name"], getattr(ns, "q_" + q["option"])) for q in c["query"] if getattr(ns, "q_" + q["option"]) is not None]
    url = c["scheme"] + "://" + c["host"] + path + ("?" + urllib.parse.urlencode(query) if query else "")
    body = getattr(ns, "body", None)
    ctype = None
    if body is not None:
        # Bodies are not captured below CF 10; a JSON body then goes out as JSON, anything else as text.
        try:
            json.loads(body)
            guess = "application/json"
        except ValueError:
            guess = "text/plain;charset=UTF" + D + "8"
        ctype = c["body"]["mime"] or guess
    return {"command": c["name"], "method": c["method"], "url": url, "risk": c["risk"], "body": body,
            "content_type": ctype}


def send(request, timeout):
    headers = {"User" + D + "Agent": "FlowCLI/1", "Accept": "application/json, text/plain, */*"}
    extra = os.environ.get("FLOWCLI_HEADERS")
    if extra:
        headers.update({str(k): str(v) for k, v in json.loads(extra).items()})
    if os.environ.get("FLOWCLI_COOKIE"):
        headers["Cookie"] = os.environ["FLOWCLI_COOKIE"]
    data = request["body"].encode("utf-8") if request["body"] is not None else None
    if data is not None and request["content_type"]:
        headers["Content" + D + "Type"] = request["content_type"]
    req = urllib.request.Request(request["url"], data=data, method=request["method"], headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status, ctype, raw = resp.status, resp.headers.get("Content" + D + "Type", ""), resp.read(2000000)
    except urllib.error.HTTPError as error:
        status, ctype, raw = error.code, error.headers.get("Content" + D + "Type", ""), error.read(2000000)
    text = raw.decode("utf-8", "replace")
    try:
        payload = json.loads(text)
    except ValueError:
        payload = text[:20000]
    return {"status": status, "content_type": ctype, "body": payload}


def run(argv):
    p = parser()
    try:
        ns = p.parse_args(argv)
    except SystemExit as stop:
        return int(stop.code or 0)
    out = {"command": ns.command}
    code = 0
    if ns.command is None:
        p.print_help()
        return 0
    if ns.command == "describe":
        out = MANIFEST
    elif ns.command == "steps":
        out = {"steps": MANIFEST["steps"]}
    else:
        c = next(x for x in MANIFEST["commands"] if x["name"] == ns.command)
        request = plan(c, ns)
        if not ns.live:
            out = dict(request, dry_run=True)
        elif c["risk"] == "write" and not ns.confirm:
            out, code = dict(request, refused=True, error="a write request needs confirm as well as live"), 3
        else:
            try:
                out = dict(request, dry_run=False, response=send(request, ns.timeout))
                code = 4 if out["response"]["status"] >= 400 else 0
            except (urllib.error.URLError, OSError, ValueError) as error:
                out, code = dict(request, dry_run=False, error=str(error)[:300]), 5
    if ns.json or ns.command == "describe":
        print(json.dumps(out, ensure_ascii=False))
    elif "method" in out:
        state = "REFUSED" if out.get("refused") else "PLAN" if out.get("dry_run") else "SENT"
        print(state, out["method"], out["url"], out.get("error", ""))
        if "response" in out:
            print(out["response"]["status"], json.dumps(out["response"]["body"], ensure_ascii=False)[:4000])
    else:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    return code


def repl():
    print(MANIFEST["title"] + ". Commands: " + ", ".join(["describe", "steps"] + [c["name"] for c in MANIFEST["commands"]]) + ". Type exit to leave.")
    while True:
        try:
            line = input(MANIFEST["name"] + "> ").strip()
        except EOFError:
            return 0
        if line in ("exit", "quit"):
            return 0
        if line:
            run(shlex.split(line))


if __name__ == "__main__":
    sys.exit(repl() if len(sys.argv) == 1 else run(sys.argv[1:]))
'''


def render_cli(manifest: dict) -> str:
    text = json.dumps(manifest, ensure_ascii=True, separators=(",", ":"))
    title = re.sub(r"[^\x20-\x7e]", "", manifest["title"]).replace('"""', "'''")
    return CLI_TEMPLATE.replace("__MANIFEST__", repr(text)).replace("__TITLE__", title)


def render_skill(manifest: dict) -> str:
    flag = D * 2

    def options(c: dict) -> str:
        opts = [flag + p["name"] + " (required)" for p in c["path_params"]] + [flag + q["option"] for q in c["query"]]
        if c["method"] not in READ_METHODS:
            fields = ", ".join(c["body"]["fields"]) or "not captured, record at CF 10"
            opts.append(flag + "body (" + (c["body"]["mime"] or "JSON or text") + "; fields: " + fields + ")")
        return ", ".join(f"`{o}`" if " " not in o else o for o in opts) or "none"

    rows = "\n".join(f"| `{c['name']}` | {c['method']} | {c['risk']} | `{c['path']}` | {options(c)} |"
                     for c in manifest["commands"])
    return (f"---\nname: {manifest['name']}\ndescription: Agent CLI for the recorded flow \"{manifest['title']}\" "
            f"({len(manifest['commands'])} commands on {', '.join(manifest['hosts']) or 'no hosts'}).\n---\n\n"
            f"# {manifest['title']}\n\nGenerated by Flow from flow `{manifest['flow_id']}` on {manifest['generated_at']}.\n\n"
            f"Run `python flowcli.py {flag}json describe` first: it prints every command, option and risk.\n\n"
            f"1. Every command only plans its request by default and prints the method and URL.\n"
            f"2. Add `{flag}live` to send. A write command also needs `{flag}confirm`; ask the owner before any write.\n"
            f"3. Put `{flag}json` before the command for structured output. No arguments opens a REPL.\n"
            f"4. Credentials are never stored. For a live call set FLOWCLI_COOKIE or FLOWCLI_HEADERS (JSON) "
            f"in the environment; never print them.\n5. A write command takes its request body as `{flag}body` "
            f"(JSON text is sent as application/json).\n\n"
            f"| Command | Method | Risk | Path | Options |\n|---|---|---|---|---|\n{rows}\n"
            + ("\n## Warnings\n\n" + "\n".join("- " + w for w in manifest["warnings"]) + "\n" if manifest["warnings"] else ""))


def generate(flow_id: str, session_dir: Path, data_root: Path) -> dict:
    if not _ID_RE.match(flow_id):
        raise ValueError("invalid flow id")
    manifest = build_manifest(flow_id, session_dir)
    target = interfaces_root(data_root) / flow_id
    target.mkdir(parents=True, exist_ok=True)
    (target / "flowcli.py").write_text(render_cli(manifest), encoding="utf-8")
    (target / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    (target / "SKILL.md").write_text(render_skill(manifest), encoding="utf-8")
    return summary(target)


def summary(target: Path) -> dict:
    manifest = _read_json(target / "manifest.json", {})
    validation = _read_json(target / "validation.json", {})
    models = validation.get("models") or []
    return {"id": manifest.get("id", target.name), "name": manifest.get("name"), "title": manifest.get("title"),
            "flow_id": manifest.get("flow_id"), "generated_at": manifest.get("generated_at"),
            "commands": len(manifest.get("commands") or []), "hosts": manifest.get("hosts") or [],
            "writes": sum(1 for c in manifest.get("commands") or [] if c.get("risk") == "write"),
            "warnings": manifest.get("warnings") or [], "cli_path": str(target / "flowcli.py"),
            "skill_path": str(target / "SKILL.md"),
            "checks": validation.get("deterministic"), "model": models[-1] if models else None}


def list_interfaces(data_root: Path) -> list[dict]:
    root = interfaces_root(data_root)
    if not root.is_dir():
        return []
    items = [summary(d) for d in root.iterdir() if d.is_dir() and (d / "manifest.json").is_file()]
    return sorted(items, key=lambda i: str(i.get("generated_at") or ""), reverse=True)


def interface_dir(data_root: Path, interface_id: str) -> Path:
    if not _ID_RE.match(str(interface_id)):
        raise ValueError("invalid interface id")
    target = interfaces_root(data_root) / interface_id
    if not (target / "manifest.json").is_file():
        raise KeyError(f"interface '{interface_id}' not found")
    return target


def call(target: Path, argv: list[str], *, allow_live: bool = False, python: str = sys.executable,
         timeout: float = 60.0) -> dict:
    """Run the CLI in a subprocess (no shell). Live flags are stripped unless allow_live."""
    if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv) or len(argv) > 60:
        raise ValueError("argv must be a list of at most 60 strings")
    flags = (D * 2 + "live", D * 2 + "confirm")
    args = [a for a in argv if allow_live or a not in flags]
    if D * 2 + "json" not in args:
        args = [D * 2 + "json"] + args
    done = subprocess.run([python, "-I", str(target / "flowcli.py")] + args, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=timeout, stdin=subprocess.DEVNULL,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        output = json.loads(done.stdout) if done.stdout.strip() else None
    except ValueError:
        output = done.stdout[:4000]
    return {"exit": done.returncode, "output": output, "stderr": done.stderr[-2000:], "argv": args}


def _replay_args(command: dict, url: str) -> list[str] | None:
    parts = urlsplit(url)
    segments = parts.path.split("/")
    args = [command["name"]]
    for pp in command["path_params"]:
        if pp["index"] >= len(segments):
            return None
        args += [D * 2 + pp["name"], segments[pp["index"]]]
    options = {q["name"]: q["option"] for q in command["query"]}
    for name, value in parse_qsl(parts.query, keep_blank_values=True):
        if name in options:
            args += [D * 2 + options[name], value]
    return args


def _same_request(planned: str, recorded: str) -> bool:
    a, b = urlsplit(planned), urlsplit(recorded)
    return (a.scheme, a.netloc.lower(), a.path) == (b.scheme, b.netloc.lower(), b.path) and \
        sorted(parse_qsl(a.query, keep_blank_values=True)) == sorted(parse_qsl(b.query, keep_blank_values=True))


def validate(target: Path, session_dir: Path | None, *, python: str = sys.executable) -> dict:
    """Deterministic checks: compiles, self describes, every command has help, and replaying the recorded
    requests through the CLI plans the same method and URL. Recorded values are used only in memory."""
    manifest = _read_json(target / "manifest.json", {})
    checks = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail[:300]})

    try:
        py_compile.compile(str(target / "flowcli.py"), doraise=True, cfile=str(target / "flowcli.pyc.check"))
        check("compiles", True)
    except py_compile.PyCompileError as error:
        check("compiles", False, str(error))
    finally:
        (target / "flowcli.pyc.check").unlink(missing_ok=True)
    described = call(target, ["describe"], python=python)
    check("describe", described["exit"] == 0 and isinstance(described["output"], dict)
          and len(described["output"].get("commands", [])) == len(manifest.get("commands", [])), described["stderr"])
    for command in manifest.get("commands", []):
        helped = call(target, [command["name"], D * 2 + "help"], python=python)
        check("help " + command["name"], helped["exit"] == 0, helped["stderr"])
    matched = total = 0
    if session_dir is not None:
        by_key = {(c["method"], c["host"], c["path"]): c for c in manifest.get("commands", [])}
        per_command: dict[str, int] = {}
        for entry in load_har_entries(session_dir):
            if not isinstance(entry, dict) or not _keep(entry):
                continue
            request = entry["request"]
            parts = urlsplit(str(request["url"]))
            command = by_key.get((str(request["method"]).upper(), (parts.netloc or "").lower(), _template(parts.path or "/")[0]))
            if command is None or per_command.get(command["name"], 0) >= 3:
                continue
            per_command[command["name"]] = per_command.get(command["name"], 0) + 1
            args = _replay_args(command, str(request["url"]))
            total += 1
            if args is None:
                continue
            planned = call(target, args, python=python)
            out = planned["output"] if isinstance(planned["output"], dict) else {}
            if planned["exit"] == 0 and out.get("dry_run") and out.get("method") == command["method"] \
                    and _same_request(str(out.get("url")), str(request["url"])):
                matched += 1
        check("replay recorded requests", total == 0 or matched == total,
              f"{matched} of {total} planned identically (at most 3 recorded requests per command)")
    writes = [c for c in manifest.get("commands", []) if c.get("risk") == "write"]
    if writes:
        c = writes[0]
        args = [c["name"]] + [a for pp in c["path_params"] for a in (D * 2 + pp["name"], "1")] + [D * 2 + "live"]
        refused = call(target, args, allow_live=True, python=python)
        out = refused["output"] if isinstance(refused["output"], dict) else {}
        check("write needs confirm", refused["exit"] == 3 and out.get("refused") is True, refused["stderr"])
    report = {"ok": all(c["ok"] for c in checks), "checks": checks, "replay": {"matched": matched, "total": total},
              "validated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    record = _read_json(target / "validation.json", {})
    record["deterministic"] = report
    (target / "validation.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    return report


def record_model_validation(target: Path, model: str, provider: str, invocations: list, *,
                            python: str = sys.executable) -> dict:
    """Score a model's invocations: each {task, argv} must plan a request for a real command (dry run).
    The model proposes, Flow checks; the score is never the model's own claim."""
    manifest = _read_json(target / "manifest.json", {})
    names = {c["name"] for c in manifest.get("commands", [])} | {"describe", "steps"}
    if not isinstance(invocations, list) or not 1 <= len(invocations) <= 20:
        raise ValueError("invocations must be a list of 1 to 20 items")
    results = []
    for item in invocations:
        task = str((item or {}).get("task", ""))[:300] if isinstance(item, dict) else ""
        argv = item.get("argv") if isinstance(item, dict) else None
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
            results.append({"task": task, "ok": False, "reason": "argv must be a non empty list of strings"})
            continue
        command = next((a for a in argv if not a.startswith(D)), "")
        ran = call(target, argv, python=python)
        out = ran["output"] if isinstance(ran["output"], dict) else {}
        ok = command in names and ran["exit"] == 0 and (command in ("describe", "steps") or out.get("dry_run") is True)
        results.append({"task": task, "argv": ran["argv"], "ok": ok,
                        "reason": "" if ok else (ran["stderr"].strip().splitlines() or ["unknown command or bad arguments"])[-1][:200]})
    passed = sum(1 for r in results if r["ok"])
    entry = {"model": str(model)[:120], "provider": str(provider)[:60], "passed": passed, "total": len(results),
             "ok": passed == len(results), "results": results,
             "validated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    record = _read_json(target / "validation.json", {})
    record["models"] = (record.get("models") or [])[-9:] + [entry]
    (target / "validation.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    return entry
