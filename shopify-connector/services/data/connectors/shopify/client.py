"""Shopify Admin GraphQL transport, with the cost-based rate limit honoured.

Shopify meters GraphQL by query cost against a leaky bucket per store
(`extensions.cost.throttleStatus`). We wait when the bucket cannot cover the next
page, and back off with jitter on THROTTLED / 429 / 5xx. ShopifyQL has a second,
windowed budget (`shopifyqlCost`, `windowResetAt`): a THROTTLED there is waited out
until the window resets, and a query costing more than the whole budget is reported
as a cost error (the caller shortens the window) instead of being retried. The access token is sent
in a header and never appears in a log line or an exception message.
"""
from __future__ import annotations

import json
import random
import re
import threading
import time
from datetime import datetime
from typing import Any, Iterator, Protocol

import httpx

from ..base import ConnectorAccessDenied, ConnectorAuthError, ConnectorCostError, ConnectorError, ConnectorThrottled, Creds

API_VERSION = "2026-07"
_SHOP_DOMAIN = re.compile(r"^[a-z0-9][a-z0-9-]*\.myshopify\.com$")
MAX_ATTEMPTS = 6
# Waiting out throttles: a ShopifyQL budget window is about 60s, so allow a few of them.
MAX_SINGLE_WAIT = 90.0
MAX_THROTTLE_WAIT = 300.0


def normalise_shop_domain(value: str) -> str:
    """'My-Store', 'my-store.myshopify.com', 'https://my-store.myshopify.com/admin' -> 'my-store.myshopify.com'."""
    v = (value or "").strip().lower()
    v = re.sub(r"^https?://", "", v).split("/")[0]
    if v and "." not in v:
        v = f"{v}.myshopify.com"
    if not _SHOP_DOMAIN.match(v):
        raise ConnectorError("Enter the store's myshopify.com domain, e.g. my-store.myshopify.com")
    return v


class Transport(Protocol):
    # `version` overrides API_VERSION for one document (a field only a newer version serves).
    def execute(self, creds: Creds, query: str, variables: dict[str, Any], *, version: str | None = None) -> dict[str, Any]: ...
    # The lines of a finished bulk operation's JSONL result.
    def download(self, url: str) -> Iterator[str]: ...
    # Pause between bulk-operation polls (injectable so tests never sleep).
    def sleep(self, seconds: float) -> None: ...


def parse_secret(secret: str) -> dict[str, str]:
    """The stored secret is either a legacy Admin API token (`shpat_...`) or a JSON
    envelope {"kind": "client_credentials", "clientId", "clientSecret"} for apps made
    in the Dev Dashboard (Shopify stopped issuing legacy custom-app tokens on
    1-Jan-2026). Client credentials are exchanged for a 24-hour access token."""
    s = (secret or "").strip()
    if s.startswith("{"):
        try:
            d = json.loads(s)
        except ValueError:
            raise ConnectorError("Stored Shopify credentials are unreadable; reconnect the store") from None
        if d.get("kind") == "client_credentials" and d.get("clientId") and d.get("clientSecret"):
            return {"kind": "client_credentials", "clientId": str(d["clientId"]), "clientSecret": str(d["clientSecret"])}
        raise ConnectorError("Stored Shopify credentials are incomplete; reconnect the store")
    return {"kind": "token", "token": s}


class HttpTransport:
    def __init__(self, timeout: float = 30.0, sleep=time.sleep, clock=time.time, client: httpx.Client | None = None):
        self._client = client or httpx.Client(timeout=timeout)
        self._sleep = sleep
        self._clock = clock
        self._tokens: dict[tuple[str, str], tuple[str, float]] = {}   # (shop, clientId) -> (token, expires_at)
        self._lock = threading.Lock()

    def _access_token(self, shop: str, secret: str, *, refresh: bool = False) -> str:
        cred = parse_secret(secret)
        if cred["kind"] == "token":
            return cred["token"]
        key = (shop, cred["clientId"])
        with self._lock:
            cached = self._tokens.get(key)
            if cached and not refresh and cached[1] - 300 > self._clock():
                return cached[0]
            try:
                resp = self._client.post(
                    f"https://{shop}/admin/oauth/access_token",
                    data={"grant_type": "client_credentials", "client_id": cred["clientId"], "client_secret": cred["clientSecret"]},
                )
            except httpx.HTTPError as e:
                raise ConnectorError(f"Could not reach Shopify ({type(e).__name__})") from None
            if resp.status_code in (400, 401, 403):
                # Surface Shopify's own error code: it distinguishes wrong id/secret from
                # "store outside the app's organisation" (shop_not_permitted) from "app
                # not installed". Guessing between those cost a whole evening once.
                try:
                    body = resp.json()
                except ValueError:
                    body = {}
                detail = " / ".join(str(body[k]) for k in ("error", "error_description") if body.get(k))
                if not detail:   # unknown shape: show what Shopify actually said (its body never carries our secret)
                    detail = f"HTTP {resp.status_code}: {resp.text.strip()[:300] or '(empty body)'}"
                raise ConnectorAuthError(f"Shopify rejected the Client ID / secret: {detail}")
            if resp.status_code != 200:
                raise ConnectorError(f"Shopify token exchange failed (HTTP {resp.status_code})")
            body = resp.json()
            token = body.get("access_token")
            if not token:
                raise ConnectorError("Shopify returned no access token")
            self._tokens[key] = (token, self._clock() + float(body.get("expires_in") or 86399))
            return token

    def execute(self, creds: Creds, query: str, variables: dict[str, Any], *, version: str | None = None) -> dict[str, Any]:
        shop = normalise_shop_domain(creds.account_ref)
        if version is not None and not re.fullmatch(r"\d{4}-\d{2}", version):
            raise ConnectorError("invalid Shopify API version")
        url = f"https://{shop}/admin/api/{version or API_VERSION}/graphql.json"
        refreshed = False
        waited = 0.0                     # seconds spent waiting out throttles for this request
        headers = {"X-Shopify-Access-Token": self._access_token(shop, creds.secret), "Content-Type": "application/json"}
        for attempt in range(MAX_ATTEMPTS):
            try:
                resp = self._client.post(url, json={"query": query, "variables": variables}, headers=headers)
            except httpx.HTTPError as e:
                if attempt == MAX_ATTEMPTS - 1:
                    raise ConnectorError(f"Could not reach Shopify ({type(e).__name__})") from None
                self._backoff(attempt)
                continue
            if resp.status_code in (401, 403):
                # A cached 24-hour token can expire early (app reinstalled, secret rotated): mint once more.
                if not refreshed and parse_secret(creds.secret)["kind"] == "client_credentials":
                    refreshed = True
                    headers["X-Shopify-Access-Token"] = self._access_token(shop, creds.secret, refresh=True)
                    continue
                # Say what Shopify said (its body never carries our token): "rejected" alone
                # cannot tell an invalid token from a missing scope or an app not installed.
                raise ConnectorAuthError(f"Shopify rejected the access token (HTTP {resp.status_code}: {resp.text.strip()[:300] or 'empty body'})")
            if resp.status_code == 404:
                raise ConnectorError("Store not found — check the myshopify.com domain")
            if resp.status_code == 429 or resp.status_code >= 500:
                try:
                    body = resp.json()
                except ValueError:
                    body = {}
                if resp.status_code == 429:
                    _raise_if_never_fits(body)
                retry_after = _float(resp.headers.get("Retry-After"))
                wait = retry_after if retry_after is not None else (
                    self._throttle_wait(body, attempt) if resp.status_code == 429 else self._delay(attempt))
                if attempt == MAX_ATTEMPTS - 1 or waited + wait > MAX_THROTTLE_WAIT:
                    if resp.status_code == 429:
                        raise ConnectorThrottled(_throttle_message(body, waited))
                    raise ConnectorError(f"Shopify is unavailable (HTTP {resp.status_code})")
                self._sleep(wait)
                waited += wait
                continue
            if resp.status_code != 200:
                raise ConnectorError(f"Shopify returned HTTP {resp.status_code}")
            body = resp.json()
            errors = _errors(body)
            if any((e.get("extensions") or {}).get("code") == "THROTTLED" for e in errors):
                # A query costing more than the whole budget can never run: say so now
                # (the caller shrinks it) instead of burning every retry on it.
                _raise_if_never_fits(body)
                wait = self._throttle_wait(body, attempt)
                if attempt == MAX_ATTEMPTS - 1 or waited + wait > MAX_THROTTLE_WAIT:
                    raise ConnectorThrottled(_throttle_message(body, waited))
                self._sleep(wait)
                waited += wait
                continue
            if errors:
                raise query_error(errors)
            self._pace(body)
            return body
        raise ConnectorThrottled(_throttle_message({}, waited))

    def download(self, url: str) -> Iterator[str]:
        return download_lines(url)

    def sleep(self, seconds: float) -> None:
        self._sleep(seconds)

    def _pace(self, body: dict) -> None:
        """After a success, wait until every budget the response reports can cover a query
        like this one again (the next page or chunk costs about the same), so the next
        request is not throttled. A ShopifyQL throttle restarts its window, so not
        tripping it matters more than for the leaky bucket."""
        waits = [w for b in budgets(body) if (w := self._budget_wait(b, throttled=False)) is not None]
        wait = max(waits, default=0.0)
        if wait > 0:
            self._sleep(min(wait, MAX_SINGLE_WAIT))

    def _throttle_wait(self, body: dict, attempt: int) -> float:
        """How long to wait after THROTTLED / 429: until the ShopifyQL window resets, or
        until the leaky bucket refills enough, or (no usable cost info) exponential
        backoff from 2s. Never an immediate retry."""
        waits = [w for b in budgets(body) if (w := self._budget_wait(b, throttled=True)) is not None]
        wait = max(waits, default=0.0) or min(60.0, 2.0 * 2 ** attempt) + random.uniform(0, 1.0)
        return max(1.0, min(wait, MAX_SINGLE_WAIT))

    def _budget_wait(self, b: dict, *, throttled: bool) -> float | None:
        needed = b.get("requested") or 100.0
        available = b.get("available")
        if b.get("reset_at") is not None:
            # Windowed (ShopifyQL): once throttled, wait the window out whatever `available` says.
            if not throttled and (available is None or available >= needed):
                return 0.0
            return max(0.0, b["reset_at"] - self._clock()) + random.uniform(0.5, 1.5)
        if available is not None and b.get("restore"):
            if available >= needed:
                return None if throttled else 0.0      # throttled with headroom: no signal, back off
            return (needed - available) / b["restore"] + random.uniform(0, 0.25)
        return None

    def _delay(self, attempt: int) -> float:
        return min(30.0, 0.5 * 2 ** attempt) + random.uniform(0, 0.5)

    def _backoff(self, attempt: int) -> None:
        self._sleep(self._delay(attempt))


def query_error(errors: list[dict]) -> ConnectorError:
    """Classify a GraphQL `errors` array: refused fields (protected customer data) and
    an over-cost query get their own types so the connector can degrade or shrink."""
    codes = {(e.get("extensions") or {}).get("code") for e in errors}
    message = "Shopify query failed: " + "; ".join(str(e.get("message")) for e in errors)[:300]
    if codes == {"ACCESS_DENIED"}:
        return ConnectorAccessDenied(message, [list(e.get("path") or []) for e in errors])
    if codes & {"MAX_COST_EXCEEDED", "RESPONSE_TOO_LARGE"}:
        return ConnectorCostError(message)
    return ConnectorError(message)


def download_lines(url: str, client: httpx.Client | None = None) -> Iterator[str]:
    """Stream a finished bulk operation's JSONL (a signed storage URL: no Shopify token
    is sent, and none is needed)."""
    own = client is None
    c = client or httpx.Client(timeout=120.0)
    try:
        with c.stream("GET", url) as resp:
            if resp.status_code != 200:
                raise ConnectorError(f"Could not download Shopify's bulk export (HTTP {resp.status_code})")
            for line in resp.iter_lines():
                if line.strip():
                    yield line
    except httpx.HTTPError as e:
        raise ConnectorError(f"Could not download Shopify's bulk export ({type(e).__name__})") from None
    finally:
        if own:
            c.close()


def _errors(body: dict) -> list[dict]:
    """GraphQL `errors` as a list of objects (a REST-style 429 body has `"errors": "Throttled"`)."""
    errs = body.get("errors") if isinstance(body, dict) else None
    if isinstance(errs, list):
        return [e for e in errs if isinstance(e, dict)]
    return [{"message": errs}] if isinstance(errs, str) and errs else []


def _float(v: Any) -> float | None:
    try:
        return float(v) if v is not None and v != "" else None
    except (TypeError, ValueError):
        return None


def _epoch(v: Any) -> float | None:
    if not v:
        return None
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def budgets(body: dict) -> list[dict]:
    """Every rate budget a response reports, in one shape {requested, maximum, available,
    restore, reset_at}. Shopify uses three:
    - the Admin GraphQL leaky bucket: `extensions.cost` {requestedQueryCost,
      throttleStatus {maximumAvailable, currentlyAvailable, restoreRate}};
    - ShopifyQL's own windowed budget on success: `extensions.shopifyqlCost`
      {requestedQueryCost, maximumAvailable, currentlyAvailable, windowResetAt};
    - the same on a THROTTLED error: `errors[].extensions.cost` (no throttleStatus,
      a windowResetAt instead)."""
    raw: list[dict] = []
    ext = body.get("extensions") or {}
    for e in _errors(body):
        c = (e.get("extensions") or {}).get("cost")
        if isinstance(c, dict):
            raw.append(c)
    for key in ("shopifyqlCost", "cost"):
        if isinstance(ext.get(key), dict):
            raw.append(ext[key])
    out = []
    for c in raw:
        ts = c.get("throttleStatus") or {}
        b = {"requested": _float(c.get("requestedQueryCost")),
             "maximum": _float(c.get("maximumAvailable", ts.get("maximumAvailable"))),
             "available": _float(c.get("currentlyAvailable", ts.get("currentlyAvailable"))),
             "restore": _float(ts.get("restoreRate")),
             "reset_at": _epoch(c.get("windowResetAt"))}
        if any(v is not None for v in b.values()):
            out.append(b)
    return out


def _raise_if_never_fits(body: dict) -> None:
    for b in budgets(body):
        if b["requested"] is not None and b["maximum"] and b["requested"] > b["maximum"]:
            raise ConnectorCostError(
                f"Shopify query costs {b['requested']:g} points, more than the {b['maximum']:g} "
                "the store allows per request window")


def _throttle_message(body: dict, waited: float) -> str:
    """'Shopify kept throttling the request ...' with the budget Shopify reported, so the
    manifest says which budget ran out (cost figures only, never anything secret)."""
    msg = "Shopify kept throttling the request"
    for e in _errors(body):
        if (e.get("extensions") or {}).get("code") == "THROTTLED" and e.get("message"):
            msg += f" ({str(e['message'])[:120]})"
            break
    bs = budgets(body)
    if bs:
        b = bs[0]
        parts = [f"{k} {b[k]:g}" for k in ("requested", "available", "maximum") if b[k] is not None]
        if parts:
            msg += "; budget: " + ", ".join(parts)
    msg += f"; waited {waited:.0f}s; the next scheduled sync tries again"
    return msg
