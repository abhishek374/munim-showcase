"""The one LLM call of the context builder: Gemini with Google Search grounding, pinned model,
budgeted, and recorded in the tenant's usage ledger.

- Model: CONTEXT_MODEL, default `gemini-3.1-pro-preview` (a pinned Pro build, the class Munim's
  planner runs as `gemini-pro-latest`; never an alias here).
- Key: GEMINI_API_KEY, the name Munim uses. For LOCAL runs only, when the d2c env lacks it,
  it is read at runtime from Munim's .env (MUNIM_ENV_FILE). The value is never logged or copied.
- Grounding: the `google_search` tool. Its citations come back as grounding supports (a text
  segment + the web chunks behind it); `Citation` carries them to the builder, which turns
  `[web]` tags into `[web: <url>]`. Google's redirect links are resolved to the real page.
- Cost: from the response's usage metadata at Gemini list prices (below), plus every Google
  Search query. Written to the ledger (tenancy.llm_ledger_path) under a stable name.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Protocol

from tenancy import llm_ledger_path

LEDGER_NAME = "business-context"            # stable: usage rows group by it; never rename
DEFAULT_MODEL = "gemini-3.1-pro-preview"
JUDGE_MODEL = "gemini-3.5-flash"           # the eval's claim checker (munim_context.evaluate)
BUDGET_USD = 0.50
MUNIM_ENV_FILE = r"C:/Users/Abhishek Anand/Projects/Analytics Platform/Munim/.env"

# Gemini API paid tier, standard, USD per 1M tokens, prompts <= 200k (ai.google.dev/gemini-api/docs/pricing,
# read 2-Oct-2026). Thinking is billed as output. Google Search grounding on 3.x: $14 per 1,000
# queries after 5,000 free a month (priced here at list, ignoring the free allowance).
PRICES = {
    "gemini-3.1-pro-preview": {"in": 2.00, "out": 12.00, "cached": 0.20, "search": 0.014},
    "gemini-2.5-pro": {"in": 1.25, "out": 10.00, "cached": 0.125, "search": 0.035},   # per grounded prompt
    "gemini-3.5-flash": {"in": 1.50, "out": 9.00, "cached": 0.15, "search": 0.014},
}
# What a grounded research call usually adds, for the up-front estimate.
EST_SEARCHES = 6
EST_SEARCH_PROMPT_TOKENS = 1500            # grounding results counted as tool-use prompt tokens
EST_OUTPUT_TOKENS = 5000
EST_THINKING_TOKENS = 8000


def model_name() -> str:
    return os.environ.get("CONTEXT_MODEL") or DEFAULT_MODEL


def price(model: str) -> dict:
    m = model.removeprefix("models/")
    return PRICES.get(m) or next((v for k, v in PRICES.items() if m.startswith(k)), PRICES[DEFAULT_MODEL])


def _dotenv_value(path: str, name: str) -> str | None:
    p = Path(path)
    if not p.exists():
        return None
    for line in p.read_text(encoding="utf-8").splitlines():
        if line.strip().startswith(f"{name}="):
            v = line.split("=", 1)[1].split(" #", 1)[0].strip().strip('"').strip("'")
            return v or None
    return None


def api_key() -> str | None:
    """GEMINI_API_KEY from the environment; locally, Munim's .env as a fallback. Never in production."""
    k = os.environ.get("GEMINI_API_KEY")
    if k:
        return k
    if (os.environ.get("APP_ENV") or os.environ.get("NODE_ENV") or "").lower() == "production":
        return None
    return _dotenv_value(os.environ.get("MUNIM_ENV_FILE") or MUNIM_ENV_FILE, "GEMINI_API_KEY")


@dataclass
class Usage:
    model: str
    input_tokens: int = 0            # prompt tokens, excluding cached
    cached_tokens: int = 0
    tool_prompt_tokens: int = 0      # grounding results fed back to the model
    output_tokens: int = 0
    thinking_tokens: int = 0
    search_queries: int = 0
    calls: int = 0

    def cost_usd(self) -> float:
        p = price(self.model)
        tok = ((self.input_tokens + self.tool_prompt_tokens) * p["in"] + self.cached_tokens * p["cached"]
               + (self.output_tokens + self.thinking_tokens) * p["out"]) / 1e6
        return round(tok + self.search_queries * p["search"], 4)


def estimate_usd(prompt_chars: int, model: str, *, web: bool) -> float:
    p = price(model)
    inp = prompt_chars / 4 + (EST_SEARCHES * EST_SEARCH_PROMPT_TOKENS if web else 0)
    out = EST_OUTPUT_TOKENS + EST_THINKING_TOKENS
    return round((inp * p["in"] + out * p["out"]) / 1e6 + (EST_SEARCHES * p["search"] if web else 0), 3)


@dataclass
class Citation:
    text: str                        # the answer segment Google says is grounded
    urls: list[str]                  # the web pages behind it


@dataclass
class LLMResult:
    text: str
    usage: Usage
    stop_reason: str | None
    sources: list[str] = field(default_factory=list)
    citations: list[Citation] = field(default_factory=list)
    queries: list[str] = field(default_factory=list)


class LLM(Protocol):
    def __call__(self, system: str, user: str, *, web: bool) -> LLMResult: ...


# A failure that is about the setup, not the brand: no key, a key Google refuses, no credit or
# quota, rate limits. Gemini answers these before running the model, so they cost nothing and
# must never use up a brand's paid attempts (founder, 4-Oct).
# Only ever applied to an exception raised by the LLM call itself (builder.build wraps that one
# call and re-raises LLMSetupError): an error after the call (writing files, a full disk with
# "quota" in its text) was billed, so it must never read as "nothing ran" (review P2-1, 5-Oct).
SETUP_STATUS = {401, 402, 403, 429}
SETUP_MARKERS = ("API_KEY_INVALID", "API key not valid", "PERMISSION_DENIED", "UNAUTHENTICATED",
                 "RESOURCE_EXHAUSTED", "GEMINI_API_KEY is not set")


class LLMSetupError(RuntimeError):
    """The LLM call was refused over the setup (key, credit, quota) before the model ran.
    Raised only from the call path in builder.build, so it never covers work after the call."""


def is_setup_error(e: BaseException) -> bool:
    if isinstance(e, LLMSetupError):
        return True
    status = getattr(e, "code", None) or getattr(e, "status_code", None)
    if isinstance(status, int) and status in SETUP_STATUS:
        return True
    text = f"{getattr(e, 'status', '') or ''} {e}"
    return any(m in text for m in SETUP_MARKERS)


def key_fingerprint() -> str | None:
    """A short, one-way tag of the configured key (never the key): a new key starts fresh."""
    import hashlib  # noqa: PLC0415

    k = api_key()
    return hashlib.sha256(k.encode()).hexdigest()[:12] if k else None


def resolve_url(url: str, fetch: Callable[[str], str] | None = None) -> str:
    """Google grounding links are redirects (vertexaisearch.cloud.google.com/grounding-api-redirect/...).
    Follow one hop to the real page so the tag names it; keep the link if the hop fails."""
    if "grounding-api-redirect" not in url:
        return url
    try:
        if fetch:
            return fetch(url)
        import httpx
        r = httpx.get(url, follow_redirects=False, timeout=10)
        return r.headers.get("location") or url
    except Exception:  # noqa: BLE001
        return url


def usage_from(meta: Any, model: str, queries: int) -> Usage:
    g = lambda k: int(getattr(meta, k, 0) or 0)  # noqa: E731
    cached = g("cached_content_token_count")
    return Usage(model=model, input_tokens=g("prompt_token_count") - cached, cached_tokens=cached,
                 tool_prompt_tokens=g("tool_use_prompt_token_count"), output_tokens=g("candidates_token_count"),
                 thinking_tokens=g("thoughts_token_count"), search_queries=queries, calls=1)


def gemini_llm(system: str, user: str, *, web: bool, model: str | None = None) -> LLMResult:
    """Real call. Grounded with Google Search when `web`."""
    from google import genai                      # local import: unit tests never need the SDK
    from google.genai import types

    key = api_key()
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not set")
    model = model or model_name()
    client = genai.Client(api_key=key)
    cfg = types.GenerateContentConfig(
        system_instruction=system, max_output_tokens=16000,
        tools=[types.Tool(google_search=types.GoogleSearch())] if web else None,
    )
    resp = client.models.generate_content(model=model, contents=user, config=cfg)
    cand = (resp.candidates or [None])[0]
    parts = (cand.content.parts if cand and cand.content else None) or []
    text = "".join(p.text or "" for p in parts if not getattr(p, "thought", False))
    gm = getattr(cand, "grounding_metadata", None) if cand else None
    queries = list(getattr(gm, "web_search_queries", None) or [])
    resolved: dict[int, str] = {}
    for i, c in enumerate(getattr(gm, "grounding_chunks", None) or []):
        uri = getattr(getattr(c, "web", None), "uri", None)
        if uri:
            resolved[i] = resolve_url(uri)
    cites = []
    for s in getattr(gm, "grounding_supports", None) or []:
        seg = getattr(getattr(s, "segment", None), "text", None)
        urls = [resolved[i] for i in (getattr(s, "grounding_chunk_indices", None) or []) if i in resolved]
        if seg and urls:
            cites.append(Citation(seg, urls))
    usage = usage_from(resp.usage_metadata, model, len(queries))
    stop = str(getattr(cand, "finish_reason", None)) if cand else None
    if not text.strip():
        raise RuntimeError(f"Gemini returned no text (finish reason {stop})")
    return LLMResult(text=text, usage=usage, stop_reason=stop, sources=sorted(set(resolved.values())),
                     citations=cites, queries=queries)


def record(tenant_id: str, usage: Usage, *, status: str, requested_model: str, name: str = LEDGER_NAME,
           notes: dict | None = None) -> dict:
    row = {
        "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "env": os.environ.get("APP_ENV") or os.environ.get("NODE_ENV") or "local",
        "source": "data-service",
        "name": name,
        "tenant_id": tenant_id,
        "requested_model": requested_model,
        "model": usage.model,
        "calls": usage.calls,
        "input_tokens": usage.input_tokens,
        "cached_tokens": usage.cached_tokens,
        "tool_prompt_tokens": usage.tool_prompt_tokens,
        "output_tokens": usage.output_tokens,
        "thinking_tokens": usage.thinking_tokens,
        "search_queries": usage.search_queries,
        "cost_usd": usage.cost_usd(),
        "status": status,
    } | ({"notes": notes} if notes else {})
    p = llm_ledger_path(tenant_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, sort_keys=True) + "\n")
    return row
