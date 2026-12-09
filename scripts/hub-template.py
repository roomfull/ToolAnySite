#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AnySite Connect Standalone HTTP Executor (zero third-party dependencies).
Shared execution kernel for both:
  1. anysite-connect Skill ZIP (pfm_jiuwen run_skill_script stdin JSON + PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS
     + PFM_SKILL_ARTIFACT_DIR/result.json paginated table card projection, or JiuwenSwarm / CLI).
  2. anysite-connect-mcp Production MCP Server (stdio JSON-RPC + Streamable HTTP /mcp + REST /v1/*).
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import contextlib
import json
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

_HERE = Path(__file__).resolve().parent
ROOT_DIR = _HERE if (_HERE / "specs").is_dir() else _HERE.parent
SPECS_DIR = (_HERE / "specs") if (_HERE / "specs").is_dir() else (ROOT_DIR / "references" / "specs")
NOTES_DIR = (_HERE / "notes") if (_HERE / "notes").is_dir() else (ROOT_DIR / "references" / "systems")
XSSI_PREFIXES = (")]}'", "for (;;);", "while(1);")
MAX_STDOUT_PREVIEW_ROWS = 25
MAX_ARTIFACT_COLUMNS = 50
MAX_ARTIFACT_ROWS = 50000

_AUTH_TLS = threading.local()


def _current_auth_override() -> Tuple[Dict[str, Dict[str, str]], Dict[str, str]]:
    by_origin = getattr(_AUTH_TLS, "by_origin", None) or {}
    fallback = getattr(_AUTH_TLS, "fallback", None) or {}
    return dict(by_origin), dict(fallback)


@contextlib.contextmanager
def request_auth_scope(
    origin_headers: Optional[Dict[str, Dict[str, str]]] = None,
    fallback_headers: Optional[Dict[str, str]] = None,
) -> Iterator[None]:
    prev_by_origin = getattr(_AUTH_TLS, "by_origin", None)
    prev_fallback = getattr(_AUTH_TLS, "fallback", None)
    norm_origin: Dict[str, Dict[str, str]] = {}
    if isinstance(origin_headers, dict):
        for orig, hmap in origin_headers.items():
            if isinstance(hmap, dict):
                norm_origin[origin_of(str(orig))] = {
                    str(k).lower(): str(v) for k, v in hmap.items() if isinstance(v, str) and v
                }
    norm_fb: Dict[str, str] = {}
    if isinstance(fallback_headers, dict):
        norm_fb = {str(k).lower(): str(v) for k, v in fallback_headers.items() if isinstance(v, str) and v}
    _AUTH_TLS.by_origin = norm_origin
    _AUTH_TLS.fallback = norm_fb
    try:
        yield
    finally:
        _AUTH_TLS.by_origin = prev_by_origin
        _AUTH_TLS.fallback = prev_fallback


def load_all_specs() -> Dict[str, Dict[str, Any]]:
    specs: Dict[str, Dict[str, Any]] = {}
    if not SPECS_DIR.is_dir():
        return specs
    for path in sorted(SPECS_DIR.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            name = str(data.get("name") or path.stem).strip().lower()
            specs[name] = data
        except Exception:
            continue
    return specs


def parse_cookie_header(raw_cookie: str) -> Dict[str, str]:
    jar: Dict[str, str] = {}
    for part in (raw_cookie or "").split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            k = k.strip()
            if k:
                jar[k] = v.strip()
    return jar


def origin_of(url: str) -> str:
    p = urllib.parse.urlsplit(url)
    scheme = (p.scheme or "http").lower()
    host = (p.hostname or "").lower()
    port = p.port
    default_port = 443 if scheme == "https" else 80
    if port and port != default_port:
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"


def resolve_origin_auth_headers(target_url: str) -> Dict[str, str]:
    """
    Read per-origin auth headers from PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS (if present) or
    TOOL_ANYSITE_ORIGIN_HEADERS / TOOL_ANYSITE_COOKIE for local CLI & JiuwenSwarm runs.
    Note: In pfm_jiuwen, Python's urllib opener shim ALSO injects headers automatically;
    reading them here additionally allows resolving explicit cookie:<name> / session:<header> slots
    (such as copying a CSRF cookie into an X-CSRF-Token header). Never log or return these values!
    """
    target_orig = origin_of(target_url)
    headers: Dict[str, str] = {}

    for env_key in (
        "PFM_MCP_CONTEXT_AUTH_ORIGIN_HEADERS",
        "PFM_TOOL_CONTEXT_AUTH_ORIGIN_HEADERS",
        "ANYSITE_ORIGIN_HEADERS",
        "TOOL_ANYSITE_ORIGIN_HEADERS",
    ):
        raw = os.environ.get(env_key, "").strip()
        if not raw:
            continue
        try:
            mapping = json.loads(raw)
            if isinstance(mapping, dict):
                for orig, hmap in mapping.items():
                    if origin_of(str(orig)) == target_orig and isinstance(hmap, dict):
                        for hk, hv in hmap.items():
                            if isinstance(hv, str) and hv:
                                headers[str(hk).lower()] = hv
        except Exception:
            pass

    scoped_by_origin, scoped_fallback = _current_auth_override()
    if target_orig in scoped_by_origin:
        headers.update(scoped_by_origin[target_orig])
    for fk, fv in scoped_fallback.items():
        if fk not in headers and fv:
            headers[fk] = fv

    fallback_cookie = (
        os.environ.get("ANYSITE_COOKIE", "").strip()
        or os.environ.get("TOOL_ANYSITE_COOKIE", "").strip()
    )
    if fallback_cookie and "cookie" not in headers:
        headers["cookie"] = fallback_cookie
    return headers


def unescape_pointer_token(token: str) -> str:
    return token.replace("~1", "/").replace("~0", "~")


def set_json_pointer(doc: Any, pointer: str, value: Any) -> Any:
    if pointer == "":
        return value
    if not pointer.startswith("/"):
        raise ValueError(f"Invalid JSON pointer: {pointer}")
    tokens = [unescape_pointer_token(t) for t in pointer[1:].split("/")]
    if isinstance(doc, (dict, list)):
        root = json.loads(json.dumps(doc))
    else:
        root = {}
    cur = root
    for tok in tokens[:-1]:
        if isinstance(cur, list):
            cur = cur[int(tok)]
        else:
            if tok not in cur or not isinstance(cur[tok], (dict, list)):
                cur[tok] = {}
            cur = cur[tok]
    last = tokens[-1]
    if isinstance(cur, list):
        cur[int(last)] = value
    else:
        cur[last] = value
    return root


def apply_nested_layers(raw_text: str, steps: List[str], value: Any) -> str:
    if not steps:
        return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    head = steps[0]
    rest = steps[1:]
    if head == "b64":
        decoded = base64.b64decode(raw_text).decode("utf-8")
        updated = apply_nested_layers(decoded, rest, value)
        return base64.b64encode(updated.encode("utf-8")).decode("ascii")
    if head.startswith("json:"):
        ptr = head[len("json:"):]
        parsed = json.loads(raw_text) if raw_text.strip() else {}
        if not rest:
            updated_obj = set_json_pointer(parsed, ptr, value)
        else:
            cur = parsed
            for tok in ([unescape_pointer_token(t) for t in ptr[1:].split("/")] if ptr else []):
                cur = cur[int(tok)] if isinstance(cur, list) else cur[tok]
            updated_leaf = apply_nested_layers(str(cur), rest, value)
            updated_obj = set_json_pointer(parsed, ptr, updated_leaf)
        return json.dumps(updated_obj, ensure_ascii=False, separators=(",", ":"))
    raise ValueError(f"Unsupported nested codec step: {head}")


def set_at_request(req: Dict[str, Any], at: List[str], value: Any) -> None:
    root = at[0]
    rest = at[1:]
    str_val = value if isinstance(value, str) else (
        "true" if value is True else "false" if value is False else str(value)
    )

    if root.startswith("path:"):
        idx = int(root.split(":", 1)[1])
        parts = urllib.parse.urlsplit(req["url"])
        segs = parts.path.split("/")
        target_idx = idx + 1 if parts.path.startswith("/") else idx
        while len(segs) <= target_idx:
            segs.append("")
        leaf = apply_nested_layers(urllib.parse.unquote(segs[target_idx]), rest, value) if rest else str_val
        segs[target_idx] = urllib.parse.quote(str(leaf), safe="")
        req["url"] = urllib.parse.urlunsplit((parts.scheme, parts.netloc, "/".join(segs), parts.query, parts.fragment))
        return

    m_query = re.match(r"^query(?:\[(\d+)\])?:(.+)$", root)
    if m_query:
        occ = int(m_query.group(1) or "0")
        key = m_query.group(2)
        parts = urllib.parse.urlsplit(req["url"])
        pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        seen = 0
        replaced = False
        new_pairs: List[Tuple[str, str]] = []
        for k, v in pairs:
            if k == key:
                if seen == occ:
                    new_v = apply_nested_layers(v, rest, value) if rest else str_val
                    new_pairs.append((k, str(new_v)))
                    replaced = True
                else:
                    new_pairs.append((k, v))
                seen += 1
            else:
                new_pairs.append((k, v))
        if not replaced:
            new_v = apply_nested_layers("", rest, value) if rest else str_val
            new_pairs.append((key, str(new_v)))
        new_query = urllib.parse.urlencode(new_pairs)
        req["url"] = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, new_query, parts.fragment))
        return

    if root.startswith("header:"):
        hname = root.split(":", 1)[1].lower()
        cur = req["headers"].get(hname, "")
        req["headers"][hname] = apply_nested_layers(cur, rest, value) if rest else str_val
        return

    m_form = re.match(r"^form(?:\[(\d+)\])?:(.+)$", root)
    if m_form:
        occ = int(m_form.group(1) or "0")
        key = m_form.group(2)
        pairs = urllib.parse.parse_qsl(req.get("body") or "", keep_blank_values=True)
        seen = 0
        replaced = False
        new_pairs = []
        for k, v in pairs:
            if k == key:
                if seen == occ:
                    new_v = apply_nested_layers(v, rest, value) if rest else str_val
                    new_pairs.append((k, str(new_v)))
                    replaced = True
                else:
                    new_pairs.append((k, v))
                seen += 1
            else:
                new_pairs.append((k, v))
        if not replaced:
            new_v = apply_nested_layers("", rest, value) if rest else str_val
            new_pairs.append((key, str(new_v)))
        req["body"] = urllib.parse.urlencode(new_pairs)
        return

    if root == "body":
        cur_body = req.get("body") or ""
        req["body"] = apply_nested_layers(cur_body, rest, value) if rest else (
            value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        )
        return

    if root.startswith("json:"):
        cur_body = req.get("body") or "{}"
        req["body"] = apply_nested_layers(cur_body, at, value)
        return

    raise ValueError(f"Unsupported slot root step: {root}")


def coerce_and_validate_args(op: Dict[str, Any], raw_args: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    params_spec = op.get("params") or []
    known_names = {p["name"] for p in params_spec}
    unknown = [k for k in raw_args.keys() if k not in known_names]
    if unknown:
        return None, f"未知参数: {', '.join(unknown)}；允许参数: {', '.join(sorted(known_names)) or '(无)'}"

    filled: Dict[str, Any] = {}
    for p in params_spec:
        name = p["name"]
        ptype = p.get("type", "string")
        if name in raw_args and raw_args[name] is not None:
            val = raw_args[name]
        elif "default" in p and p["default"] is not None:
            val = p["default"]
        elif p.get("required"):
            return None, f"缺少必填参数: {name} ({ptype})"
        else:
            continue

        try:
            if ptype == "number":
                val = float(val) if ("." in str(val)) else int(val)
            elif ptype == "boolean":
                if isinstance(val, str):
                    if val.lower() in ("true", "1"):
                        val = True
                    elif val.lower() in ("false", "0"):
                        val = False
                    else:
                        raise ValueError()
                else:
                    val = bool(val)
            elif ptype in ("object", "array") and isinstance(val, str):
                val = json.loads(val)
            elif ptype == "string" and not isinstance(val, str):
                val = str(val)
        except Exception:
            return None, f"参数 {name} 类型错误，期望 {ptype}"

        if "enum" in p and p["enum"] and str(val) not in [str(x) for x in p["enum"]]:
            return None, f"参数 {name} 取值非法，允许枚举: {', '.join(map(str, p['enum']))}"
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            if p.get("min") is not None and val < p["min"]:
                return None, f"参数 {name} 小于最小值 {p['min']}"
            if p.get("max") is not None and val > p["max"]:
                return None, f"参数 {name} 大于最大值 {p['max']}"
        filled[name] = val
    return filled, None


def parse_json_body(text: str, xssi_prefix: Optional[str] = None) -> Any:
    s = text.lstrip()
    prefix = xssi_prefix or next((p for p in XSSI_PREFIXES if s.startswith(p)), "")
    if prefix and s.startswith(prefix):
        s = s[len(prefix):].lstrip()
    decoder = json.JSONDecoder()
    # Google rt=c length-prefixed chunks (e.g. "68245\n[[...]]\n54\n[[...]]")
    if re.match(r"^\d+[ \t]*\r?\n", s):
        chunks: List[Any] = []
        i = 0
        chunk_head = re.compile(r"\s*\d+[ \t]*\r?\n\s*")
        while i < len(s):
            m = chunk_head.match(s, i)
            if not m:
                break
            i = m.end()
            if i >= len(s):
                break
            val, end = decoder.raw_decode(s, i)
            chunks.append(val)
            i = end
        if chunks:
            return chunks
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        if not prefix or prefix not in s:
            raise
        parts: List[Any] = []
        at = 0
        while at < len(s):
            val, end = decoder.raw_decode(s, at)
            parts.append(val)
            at = end
            while at < len(s) and s[at].isspace():
                at += 1
            if at >= len(s):
                break
            if not s.startswith(prefix, at):
                raise
            at += len(prefix)
            while at < len(s) and s[at].isspace():
                at += 1
            if at >= len(s):
                raise
        return parts


def extract_embedded_json(body_text: str, regex_pattern: str) -> Any:
    # JS regexes may use [^] for "any character including newline"; Python requires [\s\S].
    py_pattern = re.sub(r"(?<!\\)\[\^\]", r"[\\s\\S]", regex_pattern)
    m = re.search(py_pattern, body_text, re.DOTALL)
    if not m:
        return None
    if m.lastindex:
        # In ToolAnySite specs, group 1 marks where the JSON value starts (e.g. "{" or "["),
        # or captures the entire JSON literal. Decode starting at group 1's offset.
        start = m.start(1)
        val, _ = json.JSONDecoder().raw_decode(body_text, start)
        return val
    start = m.start(0)
    val, _ = json.JSONDecoder().raw_decode(body_text, start)
    return val


PATH_TOKEN_RE = re.compile(r'\[(\d+)\]|\[(\*)]|\["((?:[^"\\]|\\.)*)"\]|[^.\[\]]+')


def get_path(obj: Any, path: Optional[str]) -> Any:
    if not path:
        return obj
    tokens = list(PATH_TOKEN_RE.finditer(path))

    def walk(cur: Any, idx: int) -> Any:
        if idx >= len(tokens):
            return cur
        if isinstance(cur, str) and cur.lstrip().startswith(("{", "[")):
            try:
                cur = json.loads(cur)
            except Exception:
                pass
        if cur is None:
            return None
        m = tokens[idx]
        if m.group(1) is not None:
            arr_i = int(m.group(1))
            if isinstance(cur, list) and 0 <= arr_i < len(cur):
                return walk(cur[arr_i], idx + 1)
            return None
        if m.group(2) is not None:
            if not isinstance(cur, list):
                return None
            out = []
            for item in cur:
                got = walk(item, idx + 1)
                if got is None:
                    continue
                if isinstance(got, list):
                    out.extend(got)
                else:
                    out.append(got)
            return out
        key = json.loads(f'"{m.group(3)}"') if m.group(3) is not None else m.group(0)
        if isinstance(cur, dict) and key in cur:
            return walk(cur[key], idx + 1)
        if isinstance(cur, list) and key.isdigit() and int(key) < len(cur):
            return walk(cur[int(key)], idx + 1)
        return None

    return walk(obj, 0)


def apply_picks(data: Any, picks: Optional[List[str]]) -> Any:
    if not picks:
        return data

    def pick_one(item: Any) -> Dict[str, Any]:
        row: Dict[str, Any] = {}
        for spec in picks:
            regex_part = None
            lhs = spec
            if "~" in spec:
                lhs, regex_part = spec.split("~", 1)
            if "=" in lhs:
                out_name, path_expr = lhs.split("=", 1)
            else:
                path_expr = lhs
                out_name = lhs.split(".")[-1].replace("[*]", "")
            val = get_path(item, path_expr) if isinstance(item, (dict, list)) else None
            if regex_part and isinstance(val, str):
                m = re.search(regex_part, val)
                val = m.group(1) if (m and m.lastindex) else (m.group(0) if m else None)
            row[out_name.strip()] = val
        return row

    if isinstance(data, list):
        picked_rows = [pick_one(x) for x in data]
        return [r for r in picked_rows if any(v is not None for v in r.values())]
    if isinstance(data, dict):
        return pick_one(data)
    return data


def resolve_ref_value(ref: str, auth_headers: Dict[str, str], cookies: Dict[str, str]) -> Optional[str]:
    kind, name = ref.split(":", 1)
    if kind == "cookie":
        return cookies.get(name)
    if kind == "session":
        return auth_headers.get(name.lower())
    return None


def fill_template_value(
    template: str,
    args: Dict[str, Any],
    auth_headers: Dict[str, str],
    cookies: Dict[str, str],
    escape_mode: Optional[str],
) -> str:
    def repl(m: re.Match[str]) -> str:
        token = m.group(1)
        if ":" in token and token.split(":", 1)[0] in ("cookie", "session"):
            raw = resolve_ref_value(token, auth_headers, cookies) or ""
        else:
            raw = "" if token not in args or args[token] is None else str(args[token])
        if escape_mode == "url":
            return urllib.parse.quote(raw, safe="")
        if escape_mode == "json":
            return json.dumps(raw, ensure_ascii=False)[1:-1]
        return raw

    return re.sub(r"\{([^{}]+)\}", repl, template)


def send_http_request(req_obj: Dict[str, Any], timeout_sec: float = 25.0) -> Tuple[int, Dict[str, str], str]:
    url = req_obj["url"]
    method = req_obj.get("method", "GET").upper()
    headers = dict(req_obj.get("headers") or {})

    origin_headers = resolve_origin_auth_headers(url)
    for hk, hv in origin_headers.items():
        if hk not in {k.lower() for k in headers.keys()}:
            headers[hk] = hv

    for drop in ("content-length", "host", "connection", "accept-encoding"):
        for existing in list(headers.keys()):
            if existing.lower() == drop:
                del headers[existing]

    body_bytes: Optional[bytes] = None
    if method not in ("GET", "HEAD") and req_obj.get("body") is not None:
        body_bytes = str(req_obj["body"]).encode("utf-8")

    request = urllib.request.Request(url=url, data=body_bytes, headers=headers, method=method)

    def _open(use_insecure_tls: bool = False) -> Tuple[int, Dict[str, str], str]:
        if use_insecure_tls:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx))
            resp_cm = opener.open(request, timeout=timeout_sec)
        else:
            # Keep context=None so any platform-installed global urllib opener (e.g. pfm_jiuwen sitecustomize shim) runs!
            resp_cm = urllib.request.urlopen(request, timeout=timeout_sec)
        with resp_cm as resp:
            status = resp.getcode() or 200
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            raw_bytes = resp.read(16 * 1024 * 1024)
            text = raw_bytes.decode("utf-8", errors="replace")
            return status, resp_headers, text

    try:
        return _open(use_insecure_tls=False)
    except urllib.error.HTTPError as err:
        resp_headers = {k.lower(): v for k, v in (err.headers.items() if err.headers else [])}
        raw_bytes = err.read(2 * 1024 * 1024) if err.fp else b""
        return err.code, resp_headers, raw_bytes.decode("utf-8", errors="replace")
    except urllib.error.URLError as err:
        if (
            url.lower().startswith("https://")
            and isinstance(getattr(err, "reason", None), ssl.SSLError)
            and os.environ.get("TOOL_ANYSITE_INSECURE_TLS", "1") != "0"
        ):
            try:
                return _open(use_insecure_tls=True)
            except urllib.error.HTTPError as herr:
                resp_headers = {k.lower(): v for k, v in (herr.headers.items() if herr.headers else [])}
                raw_bytes = herr.read(2 * 1024 * 1024) if herr.fp else b""
                return herr.code, resp_headers, raw_bytes.decode("utf-8", errors="replace")
        raise


def build_filled_request(op_like: Dict[str, Any], args: Dict[str, Any]) -> Dict[str, Any]:
    req = {
        "method": op_like["request"]["method"],
        "url": op_like["request"]["url"],
        "headers": dict(op_like["request"].get("headers") or {}),
        "body": op_like["request"].get("body"),
    }
    auth_headers = resolve_origin_auth_headers(req["url"])
    cookies = parse_cookie_header(auth_headers.get("cookie", ""))

    for slot in op_like.get("slots") or []:
        val: Any = None
        if slot.get("template") is not None:
            val = fill_template_value(slot["template"], args, auth_headers, cookies, slot.get("escape"))
        elif slot.get("param") is not None:
            pname = slot["param"]
            if pname not in args:
                continue
            val = args[pname]
        elif slot.get("ref") is not None:
            val = resolve_ref_value(slot["ref"], auth_headers, cookies)
            if val is None:
                continue
            if slot.get("transform") == "strip-quotes":
                val = val.strip('"')
            elif slot.get("transform") == "url-decode":
                val = urllib.parse.unquote(val)
        elif slot.get("gen") == "uuid":
            val = str(uuid.uuid4())
        elif slot.get("from") is not None:
            lookup_req = build_filled_request(slot["from"], args)
            l_status, _, l_body = send_http_request(lookup_req)
            if l_status >= 400:
                raise RuntimeError(f"前置字典接口查询失败 (HTTP {l_status})")
            l_json = parse_json_body(l_body)
            val = get_path(l_json, slot.get("path"))
            if val is None:
                raise RuntimeError(f"前置字典接口未找到匹配项: path={slot.get('path')}")
        set_at_request(req, slot["at"], val)
    return req


def maybe_write_pfm_table_artifact(title: str, rows: Any, disable: bool = False) -> bool:
    artifact_dir = os.environ.get("PFM_SKILL_ARTIFACT_DIR", "").strip()
    if disable or not artifact_dir or not isinstance(rows, list) or len(rows) == 0:
        return False
    if len(rows) > MAX_ARTIFACT_ROWS or not all(isinstance(r, dict) for r in rows):
        return False

    col_keys: List[str] = []
    seen = set()
    for r in rows:
        for k in r.keys():
            ks = str(k).strip()
            if ks and ks not in seen:
                seen.add(ks)
                col_keys.append(ks)
    if not (1 <= len(col_keys) <= MAX_ARTIFACT_COLUMNS):
        return False

    normalized_rows = []
    for r in rows:
        norm = {}
        for k in col_keys:
            v = r.get(k)
            if isinstance(v, (dict, list)):
                v = json.dumps(v, ensure_ascii=False)
            norm[k] = v
        normalized_rows.append(norm)

    payload = {
        "schemaVersion": 1,
        "kind": "table",
        "title": title,
        "columns": [{"key": k, "title": k} for k in col_keys],
        "rows": normalized_rows,
    }
    try:
        out_path = Path(artifact_dir) / "result.json"
        out_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return True
    except Exception:
        return False


def execute_single_call(
    specs: Dict[str, Dict[str, Any]],
    site_name: str,
    op_name: str,
    raw_args: Dict[str, Any],
    fields: Optional[List[str]] = None,
    allow_write: bool = False,
    write_table_artifact: bool = True,
    max_chars: Optional[int] = None,
) -> Dict[str, Any]:
    t0 = time.perf_counter()
    skey = (site_name or "").strip().lower()
    site = specs.get(skey)
    if not site:
        return {
            "ok": False,
            "class": "input",
            "reason": f"未找到站点 '{site_name}'",
            "availableSites": list(specs.keys()),
            "next": "先调用 action='search' 查看已收录站点",
        }
    op = next((o for o in site.get("operations", []) if o.get("name") == op_name), None)
    if not op:
        return {
            "ok": False,
            "class": "input",
            "reason": f"站点 '{site_name}' 下不存在操作 '{op_name}'",
            "availableOps": [o.get("name") for o in site.get("operations", [])],
            "next": f"阅读 references/systems/{skey}.md 核对操作名",
        }
    is_read = bool(op.get("readOnly", True))
    if not is_read and not allow_write:
        return {
            "ok": False,
            "class": "refused",
            "reason": f"'{op_name}' 是写操作，禁止通过只读 call/batch 执行",
            "next": "仅在获得用户当轮明确确认后使用 action='call_write' 并传 confirmed=true",
        }

    coerced_args, err = coerce_and_validate_args(op, raw_args or {})
    if err or coerced_args is None:
        return {
            "ok": False,
            "class": "input",
            "reason": err,
            "expectedParams": op.get("params", []),
            "next": "修正 args 参数后重试 1 次",
        }

    try:
        filled_req = build_filled_request(op, coerced_args)
        status, resp_headers, body_text = send_http_request(filled_req)
    except Exception as exc:
        return {
            "ok": False,
            "class": "error",
            "reason": f"请求执行异常: {exc}",
            "ms": round((time.perf_counter() - t0) * 1000),
        }

    ms = round((time.perf_counter() - t0) * 1000)
    ctype = resp_headers.get("content-type", "")
    if status in (401, 403) or (status in (301, 302, 303, 307) and "login" in resp_headers.get("location", "").lower()):
        return {
            "ok": False,
            "class": "auth",
            "status": status,
            "ms": ms,
            "reason": f"目标系统返回鉴权拦截 (HTTP {status})",
            "next": "请确认当前用户已登录统一 SSO，且目标系统域名已加入平台 context-cookie.domains 白名单",
        }
    if status >= 400:
        return {
            "ok": False,
            "class": "error",
            "status": status,
            "ms": ms,
            "reason": f"目标系统返回 HTTP {status}",
        }

    resp_spec = op.get("response") or {}
    fmt = resp_spec.get("format", "json")
    try:
        if fmt == "embedded" and resp_spec.get("embedded", {}).get("regex"):
            parsed = extract_embedded_json(body_text, resp_spec["embedded"]["regex"])
            if parsed is None:
                return {"ok": False, "class": "drift", "ms": ms, "reason": "页面内嵌 JSON 正则未命中（页面可能改版或返回了登录HTML）"}
        else:
            if "html" in ctype.lower() and not body_text.lstrip().startswith(("{", "[")):
                return {
                    "ok": False,
                    "class": "auth",
                    "ms": ms,
                    "reason": "预期返回 JSON 但收到 HTML 页面（通常是统一 SSO 会话未透传或登录态已过期）",
                }
            parsed = parse_json_body(body_text, resp_spec.get("xssiPrefix"))
    except Exception:
        return {
            "ok": False,
            "class": "drift",
            "ms": ms,
            "reason": "响应体不是合法 JSON（目标系统可能返回了 SSO 登录页或接口结构变更）",
        }

    extracted = get_path(parsed, resp_spec.get("extract"))
    picked = apply_picks(extracted, resp_spec.get("pick"))
    if fields:
        picked = apply_picks(picked, fields)

    next_page = None
    has_more = None
    if op.get("paging") and op["paging"].get("next"):
        np_expr = op["paging"]["next"]
        if "~" in np_expr:
            p_part, r_part = np_expr.split("~", 1)
            raw_np = get_path(parsed, p_part)
            if isinstance(raw_np, str):
                m_np = re.search(r_part, raw_np)
                next_page = m_np.group(1) if (m_np and m_np.lastindex) else None
        else:
            next_page = get_path(parsed, np_expr)
        has_more = bool(next_page)

    artifact_written = False
    total_rows = len(picked) if isinstance(picked, list) else None
    out_data = picked
    budget_truncated = False
    if isinstance(picked, list):
        artifact_written = maybe_write_pfm_table_artifact(f"{skey}.{op_name}", picked, disable=not write_table_artifact)
        if artifact_written and len(picked) > MAX_STDOUT_PREVIEW_ROWS:
            out_data = picked[:MAX_STDOUT_PREVIEW_ROWS]
        elif max_chars and max_chars >= 256 and len(picked) > 1:
            kept: List[Any] = []
            used = 2
            for row in picked:
                chunk = len(json.dumps(row, ensure_ascii=False)) + 1
                if kept and used + chunk > max_chars:
                    budget_truncated = True
                    break
                kept.append(row)
                used += chunk
            out_data = kept

    result: Dict[str, Any] = {
        "ok": True,
        "class": "ok",
        "tier": 1,
        "site": skey,
        "op": op_name,
        "ms": ms,
        "data": out_data,
    }
    if total_rows is not None:
        result["totalRows"] = total_rows
    if budget_truncated and isinstance(out_data, list):
        result["returnedRows"] = len(out_data)
        result["previewTruncated"] = f"按 maxChars={max_chars} 预算截取前 {len(out_data)}/{total_rows} 行"
    if artifact_written:
        result["tableArtifact"] = True
        if total_rows and total_rows > MAX_STDOUT_PREVIEW_ROWS:
            result["previewTruncated"] = f"完整 {total_rows} 行已渲染至前端表格卡片，当前仅展示前 {MAX_STDOUT_PREVIEW_ROWS} 行样本"
    if next_page is not None:
        result["nextPage"] = next_page
        result["hasMore"] = has_more
    return result


def handle_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    specs = load_all_specs()
    action = str(payload.get("action") or "call").strip().lower()

    if action in ("search", "list_sites"):
        q = str(payload.get("query") or "").strip().lower()
        words = [w for w in re.split(r"\s+", q) if w]
        matches = []
        for sname, s in specs.items():
            hay = " ".join([
                sname,
                str(s.get("baseUrl") or ""),
                str(s.get("description") or ""),
                " ".join(s.get("aliases") or []),
                " ".join(f"{o.get('name','')} {o.get('description','')}" for o in s.get("operations", [])),
            ]).lower()
            if not words or any(w in hay for w in words):
                matches.append({
                    "site": sname,
                    "baseUrl": s.get("baseUrl"),
                    "description": s.get("description"),
                    "referenceDoc": f"references/systems/{sname}.md",
                    "operations": [
                        {
                            "op": o.get("name"),
                            "readOnly": o.get("readOnly", True),
                            "description": o.get("description"),
                            "params": [p.get("name") for p in o.get("params", [])],
                        }
                        for o in s.get("operations", [])
                    ],
                })
        return {"ok": True, "count": len(matches), "matches": matches}

    if action in ("ops", "list_operations"):
        sname = str(payload.get("site") or "").strip().lower()
        s = specs.get(sname)
        if not s:
            return {"ok": False, "class": "input", "reason": f"未找到站点 '{sname}'", "availableSites": list(specs.keys())}
        return {
            "ok": True,
            "site": sname,
            "baseUrl": s.get("baseUrl"),
            "referenceDoc": f"references/systems/{sname}.md",
            "operations": s.get("operations", []),
        }

    if action == "call":
        return execute_single_call(
            specs=specs,
            site_name=str(payload.get("site") or ""),
            op_name=str(payload.get("op") or ""),
            raw_args=payload.get("args") or {},
            fields=payload.get("fields"),
            allow_write=False,
            write_table_artifact=payload.get("tableCard", True) is not False,
            max_chars=int(payload["maxChars"]) if payload.get("maxChars") else None,
        )

    if action == "call_write":
        if payload.get("confirmed") is not True:
            return {
                "ok": False,
                "class": "refused",
                "reason": "写操作必须携带 confirmed=true（且仅在用户明确确认后调用）",
            }
        return execute_single_call(
            specs=specs,
            site_name=str(payload.get("site") or ""),
            op_name=str(payload.get("op") or ""),
            raw_args=payload.get("args") or {},
            fields=payload.get("fields"),
            allow_write=True,
            write_table_artifact=False,
        )

    if action == "batch":
        items = payload.get("items")
        if not isinstance(items, list) or not items or len(items) > 20:
            return {"ok": False, "class": "input", "reason": "batch 需要提供 1..20 条 items 列表"}
        concurrency = max(1, min(4, int(payload.get("concurrency") or 4)))

        parent_by_origin, parent_fallback = _current_auth_override()

        def run_item(idx_item: Tuple[int, Dict[str, Any]]) -> Dict[str, Any]:
            idx, it = idx_item
            with request_auth_scope(parent_by_origin, parent_fallback):
                res = execute_single_call(
                    specs=specs,
                    site_name=str(it.get("site") or ""),
                    op_name=str(it.get("op") or ""),
                    raw_args=it.get("args") or {},
                    fields=it.get("fields"),
                    allow_write=False,
                    write_table_artifact=False,
                    max_chars=int(it["maxChars"]) if it.get("maxChars") else None,
                )
            return {"id": it.get("id", idx + 1), **res}

        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
            results = list(pool.map(run_item, enumerate(items)))
        return {"ok": all(r.get("ok") for r in results), "results": results}

    return {"ok": False, "class": "input", "reason": f"未知 action '{action}'（支持 search / ops / call / batch / call_write）"}


def main() -> None:
    payload: Optional[Dict[str, Any]] = None
    if len(sys.argv) > 1:
        parser = argparse.ArgumentParser(description="ToolAnySite Library Skill Runner")
        parser.add_argument("action", nargs="?", default="search", help="search | ops | call | batch | call_write")
        parser.add_argument("--json", dest="raw_json", help="Full JSON payload string")
        parser.add_argument("--site", help="Target site code")
        parser.add_argument("--op", help="Operation name")
        parser.add_argument("--query", help="Search query")
        parser.add_argument("--args", dest="op_args", help="Operation args as JSON object")
        parser.add_argument("--fields", help="Comma-separated output fields")
        parser.add_argument("--items", help="Batch items as JSON array")
        parser.add_argument("--confirmed", action="store_true", help="Confirm write execution")
        ns = parser.parse_args()
        if ns.raw_json:
            payload = json.loads(ns.raw_json)
        else:
            payload = {
                "action": ns.action,
                **({"site": ns.site} if ns.site else {}),
                **({"op": ns.op} if ns.op else {}),
                **({"query": ns.query} if ns.query else {}),
                **({"args": json.loads(ns.op_args)} if ns.op_args else {}),
                **({"fields": [f.strip() for f in ns.fields.split(",") if f.strip()]} if ns.fields else {}),
                **({"items": json.loads(ns.items)} if ns.items else {}),
                **({"confirmed": True} if ns.confirmed else {}),
            }
    else:
        raw_stdin = sys.stdin.read().strip()
        payload = json.loads(raw_stdin) if raw_stdin else {"action": "search"}

    out = handle_payload(payload if isinstance(payload, dict) else {})
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
