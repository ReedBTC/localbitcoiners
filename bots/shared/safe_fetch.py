"""Fetching a URL that a payment named.

A boost's memo, boostagram or 30078 can name any URL, and the bots fetch it
from Reed's LAN, beside the Start9 and the hub (the security review of
2026-12-10, item f). Every such fetch goes through `safe_get`:

  - http or https only, on the default port;
  - with `hosts`, the host must be one of them or a subdomain of one (never a
    substring: `evilcastamatic.com` is not castamatic.com);
  - every address the host resolves to must be public (no loopback, private,
    link-local, CGNAT, multicast or reserved address);
  - redirects are followed by hand, at most three, each hop checked again;
  - the body is read to `max_bytes` and refused past it.

A host that resolves to a public address when checked and a private one when
connected (DNS rebinding) is not stopped; that needs a pinned-address
connection and is left for later.

Raises SafeFetchError on a refusal, requests' own errors on a failure.
"""

import ipaddress
import socket
from urllib.parse import urljoin, urlparse

import requests

USER_AGENT = "LocalBitcoiners-Bots/1.0 (+https://localbitcoiners.com)"
MAX_REDIRECTS = 3
DEFAULT_MAX_BYTES = 2 * 1024 * 1024


class SafeFetchError(Exception):
    pass


def host_of(url):
    """Lowercased host of `url`, '' when it has none or will not parse."""
    try:
        return (urlparse(url).hostname or "").lower().rstrip(".")
    except Exception:
        return ""


def host_is(url, *hosts):
    """True when `url`'s host is one of `hosts` or a subdomain of one."""
    h = host_of(url)
    return bool(h) and any(h == d or h.endswith("." + d) for d in hosts)


def _public(addr):
    ip = ipaddress.ip_address(addr.split("%", 1)[0])
    if getattr(ip, "ipv4_mapped", None):
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


def url_problem(url, hosts=None, resolve=socket.getaddrinfo):
    """Why `url` may not be fetched, or None."""
    try:
        u = urlparse(url)
        port = u.port
    except Exception:
        return "unparseable URL"
    if u.scheme not in ("http", "https"):
        return f"scheme {u.scheme!r}"
    if port not in (None, 80, 443):
        return f"port {port}"
    if u.username or u.password:
        return "credentials in the URL"
    host = host_of(url)
    if not host:
        return "no host"
    if hosts and not host_is(url, *hosts):
        return f"host {host} is not {' or '.join(hosts)}"
    try:
        addrs = {ai[4][0] for ai in resolve(host, port or (443 if u.scheme == "https" else 80),
                                            proto=socket.IPPROTO_TCP)}
    except (socket.gaierror, UnicodeError, OSError) as e:
        return f"{host} does not resolve ({e})"
    bad = sorted(a for a in addrs if not _public(a))
    if not addrs or bad:
        return f"{host} resolves to a non-public address {bad[0] if bad else ''}".rstrip()
    return None


class SafeResponse:
    def __init__(self, url, status_code, headers, content):
        self.url, self.status_code, self.headers, self.content = url, status_code, headers, content

    @property
    def text(self):
        return self.content.decode("utf-8", errors="replace")

    def json(self):
        import json
        return json.loads(self.content)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"{self.status_code} for {self.url}")


def safe_get(url, hosts=None, timeout=10, max_bytes=DEFAULT_MAX_BYTES, method="GET",
             headers=None, resolve=socket.getaddrinfo, session=requests):
    """Fetch `url` under the rules above and return a SafeResponse. HEAD
    returns no body."""
    hdrs = {"User-Agent": USER_AGENT, **(headers or {})}
    for _ in range(MAX_REDIRECTS + 1):
        why = url_problem(url, hosts, resolve)
        if why:
            raise SafeFetchError(f"refused {url[:120]}: {why}")
        r = session.request(method, url, timeout=timeout, allow_redirects=False, stream=True, headers=hdrs)
        try:
            if r.status_code in (301, 302, 303, 307, 308) and r.headers.get("location"):
                url = urljoin(url, r.headers["location"])
                continue
            body = b""
            if method != "HEAD":
                for chunk in r.iter_content(64 * 1024):
                    body += chunk
                    if len(body) > max_bytes:
                        raise SafeFetchError(f"refused {url[:120]}: larger than {max_bytes} bytes")
            return SafeResponse(url, r.status_code, r.headers, body)
        finally:
            r.close()
    raise SafeFetchError(f"refused {url[:120]}: more than {MAX_REDIRECTS} redirects")
