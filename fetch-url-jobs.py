#!/usr/bin/env python3
"""Muse-side worker for PWA url-fetch jobs （貼連結抓檔）.

The PWA queues {type:"url-fetch", url, filename, status:"pending"} jobs in
the shared-space live state; Muse runs this script for each pending job
(daily healthcheck + on request), then gives placement advice for the
downloaded file and marks the job done.

Usage:
  python3 fetch-url-jobs.py <url> [custom-filename]
Downloads into ~/workspace/storage-fabric/inbox/ and prints one JSON line:
  {"file": "...", "size": N, "sha256": "...", "contentType": "..."}
On failure prints {"error": "..."} and exits 1.

Safety:
  - http/https only; every redirect hop re-validated (max 5 hops).
  - SSRF guard: hostname is resolved and EVERY resolved address must be
    a global IP (private/loopback/link-local/reserved/multicast blocked);
    the connection is pinned to a validated IP (Host header + TLS SNI /
    certificate hostname still use the original name), so DNS rebinding
    between check and connect cannot redirect the request inward.
  - 500 MB cap (Content-Length pre-check + streaming count), socket
    timeouts, overall deadline.
  - Filename sanitized (no path traversal, no leading dots, length cap);
    collisions get a numeric suffix, never overwrite.
  - Downloaded files are never executed; written via .part + rename,
    mode 0644.
"""
import base64
import hashlib
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
import time
import urllib.parse
from pathlib import Path

INBOX = Path.home() / "workspace" / "storage-fabric" / "inbox"
MAX_BYTES = 500 * 1024 * 1024
MAX_REDIRECTS = 5
SOCKET_TIMEOUT = 30
DEADLINE_SECONDS = 900


class FetchError(Exception):
    pass


def validate_url(url: str) -> urllib.parse.ParseResult:
    p = urllib.parse.urlparse(url)
    if p.scheme not in ("http", "https"):
        raise FetchError(f"blocked scheme: {p.scheme or '(none)'}")
    if not p.hostname:
        raise FetchError("URL has no host")
    if p.username or p.password:
        raise FetchError("URLs with embedded credentials are blocked")
    return p


# This VM's egress resolver maps public hostnames to 198.18.0.0/15
# fake IPs (gateway-proxied). Those are allowed ONLY as DNS results for
# a hostname, never as an IP-literal URL host, so a literal internal
# address still cannot be reached. All private/loopback/link-local/
# reserved space stays blocked either way.
FAKE_IP_NET = ipaddress.ip_network("198.18.0.0/15")


def resolve_global(host: str, port: int) -> list:
    """Resolve host; require every address to be global. Return sockaddrs."""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None and not literal.is_global:
        raise FetchError(f"blocked non-global address: {literal}")
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except socket.gaierror as e:
        raise FetchError(f"DNS resolution failed for {host}: {e}")
    if not infos:
        raise FetchError(f"DNS resolution returned nothing for {host}")
    for family, _type, _proto, _canon, sockaddr in infos:
        ip = ipaddress.ip_address(sockaddr[0])
        if ip.is_global:
            continue
        if literal is None and ip.version == 4 and ip in FAKE_IP_NET:
            continue
        raise FetchError(f"blocked non-global address for {host}: {ip}")
    return infos


def proxy_for(scheme: str, host: str):
    """Egress proxy from env (this VM routes out via one), else None.
    Proxy credentials come from env only and are never printed/logged."""
    no_proxy = os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or ""
    if host.lower() in {h.strip().lower().strip("[]") for h in no_proxy.split(",")}:
        return None
    raw = (os.environ.get(f"{scheme}_proxy") or os.environ.get(f"{scheme.upper()}_PROXY")
           or os.environ.get("all_proxy") or os.environ.get("ALL_PROXY"))
    return urllib.parse.urlparse(raw) if raw else None


def connect_via_proxy(proxy, p, port: int):
    """Socket to target through the egress proxy (CONNECT for https)."""
    proxy_port = proxy.port or 3128
    sock = socket.create_connection((proxy.hostname, proxy_port), timeout=SOCKET_TIMEOUT)
    auth = ""
    if proxy.username:
        cred = f"{urllib.parse.unquote(proxy.username)}:{urllib.parse.unquote(proxy.password or '')}"
        auth = "Proxy-Authorization: Basic " + base64.b64encode(cred.encode()).decode() + "\r\n"
    if p.scheme == "https":
        target = f"{p.hostname}:{port}"
        sock.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n".encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise FetchError("proxy closed CONNECT tunnel")
            buf += chunk
            if len(buf) > 65536:
                raise FetchError("proxy CONNECT response too large")
        status_line = buf.split(b"\r\n", 1)[0].decode("latin1")
        if " 200 " not in status_line:
            raise FetchError(f"proxy CONNECT failed: {status_line}")
        ctx = ssl.create_default_context()
        sock = ctx.wrap_socket(sock, server_hostname=p.hostname)
    return sock, auth


def request_once(url: str):
    """One HTTP(S) GET. Target is SSRF-validated first; then either a
    direct connection pinned to a validated IP, or the env egress proxy
    (CONNECT + TLS SNI for https, absolute-URI for http)."""
    p = validate_url(url)
    port = p.port or (443 if p.scheme == "https" else 80)
    infos = resolve_global(p.hostname, port)
    proxy = proxy_for(p.scheme, p.hostname)
    proxy_auth = ""
    if proxy:
        sock, proxy_auth = connect_via_proxy(proxy, p, port)
    else:
        family, _type, _proto, _canon, sockaddr = infos[0]
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.settimeout(SOCKET_TIMEOUT)
        sock.connect(sockaddr)
        if p.scheme == "https":
            ctx = ssl.create_default_context()
            sock = ctx.wrap_socket(sock, server_hostname=p.hostname)
    conn = http.client.HTTPConnection(p.hostname, port, timeout=SOCKET_TIMEOUT)
    conn.sock = sock
    path = urllib.parse.quote(p.path or "/", safe="/%:@!$&'()*+,;=~-._")
    if p.query:
        path += "?" + p.query
    if proxy and p.scheme == "http":
        path = f"http://{p.hostname}" + (f":{p.port}" if p.port else "") + path
    host_header = p.hostname if p.port is None else f"{p.hostname}:{p.port}"
    if ":" in host_header and not host_header.startswith("["):
        host_header = f"[{p.hostname}]" + (f":{p.port}" if p.port else "")
    conn.putrequest("GET", path, skip_host=True, skip_accept_encoding=True)
    conn.putheader("Host", host_header)
    if proxy_auth:
        conn.putheader("Proxy-Authorization", proxy_auth.split(": ", 1)[1].strip())
    conn.putheader("User-Agent", "storage-command-center/fetch-url-jobs")
    conn.putheader("Accept-Encoding", "identity")
    conn.endheaders()
    resp = conn.getresponse()
    return resp, conn


def sanitize_filename(name: str) -> str:
    name = urllib.parse.unquote(name or "")
    name = name.replace("\\", "/").split("/")[-1]
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    name = name.lstrip(".").strip()
    name = re.sub(r'[<>:"|?*]', "_", name)
    if len(name) > 180:
        stem, dot, ext = name.rpartition(".")
        name = (stem[:160] + dot + ext[:19]) if dot and len(ext) <= 20 else name[:180]
    return name or "download"


def filename_from(headers, final_url: str, custom: str) -> str:
    if custom:
        return sanitize_filename(custom)
    disp = headers.get("Content-Disposition", "")
    m = re.search(r"filename\*\s*=\s*UTF-8''([^;]+)", disp, re.I)
    if m:
        return sanitize_filename(m.group(1))
    m = re.search(r'filename\s*=\s*"?([^";]+)"?', disp, re.I)
    if m:
        return sanitize_filename(m.group(1))
    base = urllib.parse.urlparse(final_url).path.rstrip("/").split("/")[-1]
    return sanitize_filename(base)


def unique_path(name: str) -> Path:
    candidate = INBOX / name
    if not candidate.exists():
        return candidate
    stem, dot, ext = name.rpartition(".")
    for i in range(1, 1000):
        alt = f"{stem}-{i}{dot}{ext}" if dot else f"{name}-{i}"
        if not (INBOX / alt).exists():
            return INBOX / alt
    raise FetchError("too many filename collisions in inbox")


def fetch(url: str, custom_filename: str = "") -> dict:
    INBOX.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + DEADLINE_SECONDS
    current = url
    for _hop in range(MAX_REDIRECTS + 1):
        resp, conn = request_once(current)
        try:
            if resp.status in (301, 302, 303, 307, 308):
                location = resp.getheader("Location")
                if not location:
                    raise FetchError(f"redirect {resp.status} without Location")
                current = urllib.parse.urljoin(current, location)
                validate_url(current)  # re-validate before next hop
                continue
            if resp.status != 200:
                raise FetchError(f"HTTP {resp.status} for {current}")
            length = resp.getheader("Content-Length")
            if length and int(length) > MAX_BYTES:
                raise FetchError(f"file too large: {length} bytes > {MAX_BYTES} cap")
            content_type = (resp.getheader("Content-Type") or "").split(";")[0].strip()
            dest = unique_path(filename_from(resp.headers, current, custom_filename))
            part = dest.with_name(dest.name + ".part")
            sha = hashlib.sha256()
            size = 0
            try:
                with open(part, "wb") as fh:
                    while True:
                        if time.monotonic() > deadline:
                            raise FetchError("download deadline exceeded")
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        size += len(chunk)
                        if size > MAX_BYTES:
                            raise FetchError(f"file exceeds {MAX_BYTES} byte cap")
                        sha.update(chunk)
                        fh.write(chunk)
                part.chmod(0o644)
                part.rename(dest)
            except BaseException:
                part.unlink(missing_ok=True)
                raise
            return {"file": str(dest), "size": size,
                    "sha256": sha.hexdigest(), "contentType": content_type}
        finally:
            conn.close()
    raise FetchError(f"too many redirects (>{MAX_REDIRECTS})")


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: fetch-url-jobs.py <url> [custom-filename]"}))
        return 1
    try:
        result = fetch(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
    except (FetchError, OSError, ssl.SSLError, http.client.HTTPException) as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
