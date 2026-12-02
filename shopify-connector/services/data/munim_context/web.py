"""A plain fetch of the brand's public storefront: home, about pages and Shopify's /meta.json.

Only public pages, no cookies, no credentials. Text is stripped of markup, scrubbed of
emails and phone numbers (privacy.scrub) and capped, so the prompt stays small. The
model's own server-side web search adds what these pages do not say.
"""
from __future__ import annotations

import html
import json
import re
from dataclasses import dataclass, field
from typing import Callable

import httpx

from munim_context.privacy import scrub

ABOUT_PATHS = ["/pages/about", "/pages/about-us", "/pages/our-story", "/pages/story"]
PAGE_CHARS = 5000
UA = "MunimContextBot/1.0 (+business context draft; public pages only)"


@dataclass
class Page:
    url: str
    text: str


@dataclass
class Storefront:
    base_url: str | None
    meta: dict = field(default_factory=dict)        # Shopify /meta.json: name, description, city...
    pages: list[Page] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


def html_to_text(raw: str) -> str:
    raw = re.sub(r"(?is)<(script|style|noscript|svg|template)[^>]*>.*?</\1>", " ", raw)
    raw = re.sub(r"(?is)<!--.*?-->", " ", raw)
    title = re.search(r"(?is)<title[^>]*>(.*?)</title>", raw)
    desc = re.search(r'(?is)<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']*)', raw)
    body = re.sub(r"(?s)<[^>]+>", " ", raw)
    text = html.unescape(re.sub(r"\s+", " ", body)).strip()
    head = " | ".join(html.unescape(x.group(1)).strip() for x in (title, desc) if x)
    return (f"[{head}] " if head else "") + text


Fetch = Callable[[str], tuple[int, str, str]]   # url -> (status, final_url, body)


def _http_fetch(url: str) -> tuple[int, str, str]:
    with httpx.Client(follow_redirects=True, timeout=12, headers={"User-Agent": UA}) as c:
        r = c.get(url)
        return r.status_code, str(r.url), r.text


def fetch_storefront(domain: str | None, fetch: Fetch = _http_fetch) -> Storefront:
    if not domain:
        return Storefront(base_url=None)
    domain = re.sub(r"^https?://", "", domain).strip("/")
    sf = Storefront(base_url=f"https://{domain}")
    try:
        status, final, body = fetch(sf.base_url + "/")
    except Exception as e:  # noqa: BLE001 - a dead storefront is a caveat, not a crash
        sf.errors.append(f"home: {type(e).__name__}")
        return sf
    if status >= 400:
        sf.errors.append(f"home: HTTP {status}")
        return sf
    sf.base_url = final.rstrip("/").split("?")[0]
    root = re.match(r"https?://[^/]+", sf.base_url).group(0)
    sf.base_url = root
    sf.pages.append(Page(root + "/", scrub(html_to_text(body))[:PAGE_CHARS]))
    try:
        s, _, b = fetch(root + "/meta.json")
        if s == 200:
            meta = json.loads(b)
            sf.meta = {k: scrub(str(meta[k])) for k in ("name", "description", "city", "province", "country",
                                                         "currency", "money_format", "published_products_count")
                       if meta.get(k) not in (None, "")}
    except Exception:  # noqa: BLE001
        pass
    for path in ABOUT_PATHS:
        try:
            s, final, b = fetch(root + path)
        except Exception:  # noqa: BLE001
            continue
        if s == 200 and path in final:
            sf.pages.append(Page(root + path, scrub(html_to_text(b))[:PAGE_CHARS]))
            break
    return sf
