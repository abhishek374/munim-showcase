"""Scored check of a drafted brand folder: python -m munim_context.evaluate <brand folder> [<second run>] --report eval.md

Scores (each a pass count over a total, so a run can be compared with the last one):
- sections:   the eight required sections are present, in order
- tags:       every claim line carries a source tag
- data:       every figure on a [data] line appears in the facts the draft was built from
- web:        every [web: url] claim is supported by the page at that url (fetched now). A Gemini
              Flash judge decides when a key is available; otherwise a word-overlap check does,
              and the report says which
- pii:        no email, phone, customer id or credential in any output file or the prompt
- prefill:    all ten §3b questions, each with a nudge and a valid source tag
- no_guess:   team sizes and budget are null unless a web source is cited
- stability:  with a second run on the same facts, each section's content words overlap
              (Jaccard) at least STABLE_JACCARD
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from munim_context import builder, privacy

STABLE_JACCARD = 0.35
WEB_LINE = re.compile(r"\[web:\s*(https?://[^\]\s]+)\]")

Fetch = Callable[[str], str]                       # url -> page text ("" when unreachable)
Judge = Callable[[str, str], str]                  # (claim, page text) -> SUPPORTED | UNSUPPORTED


@dataclass
class Score:
    passed: int = 0
    total: int = 0
    failures: list[str] = field(default_factory=list)

    def add(self, ok: bool, why: str = "") -> None:
        self.total += 1
        self.passed += ok
        if not ok and why:
            self.failures.append(why)

    def __str__(self) -> str:
        return f"{self.passed}/{self.total}"


def _read(p: Path) -> str:
    return p.read_text(encoding="utf-8") if p.exists() else ""


def claim_lines(md: str) -> list[tuple[str, str]]:
    """(section, line) for every bullet under the eight research sections."""
    out, cur = [], None
    for line in md.splitlines():
        h = re.match(r"^##\s+(.*)$", line)
        if h:
            cur = h.group(1).strip()
        elif cur in builder.SECTIONS and line.lstrip().startswith("- "):
            out.append((cur, line.strip()))
    return out


def _claim_text(line: str) -> str:
    return re.sub(r"\[(?:web[^\]]*|data|inferred|owner)\]", "", line).strip("-* ").strip()


def overlap_judge(claim: str, page: str) -> str:
    cw = builder._words(claim)
    pw = builder._words(page)
    return "SUPPORTED" if cw and len(cw & pw) / len(cw) >= 0.6 else "UNSUPPORTED"


def http_fetch(url: str) -> str:
    import httpx

    from munim_context.web import UA, html_to_text
    try:
        with httpx.Client(follow_redirects=True, timeout=15, headers={"User-Agent": UA}) as c:
            r = c.get(url)
            if r.status_code >= 400:
                return ""
            return html_to_text(r.text) if "html" in r.headers.get("content-type", "html") else r.text
    except Exception:  # noqa: BLE001
        return ""


def evaluate(folder: Path, *, fetch: Fetch = http_fetch, judge: Judge = overlap_judge,
             second: Path | None = None) -> dict:
    md = _read(folder / builder.CONTEXT_FILE) or _read(folder / builder.CONTEXT_DRAFT_FILE)
    facts = json.loads(_read(folder / builder.CACHE_DIR / "facts.json") or "{}")
    prefill = json.loads(_read(folder / builder.PREFILL_FILE) or "{}")
    lines = claim_lines(md)
    s: dict[str, Score] = {k: Score() for k in ("sections", "tags", "data", "web", "pii", "prefill", "no_guess", "stability")}

    heads = [h for h in re.findall(r"^## (.+)$", md, re.M) if h != builder.OWNER_SECTION]
    for want in builder.SECTIONS:
        s["sections"].add(want in heads, f"missing section: {want}")
    s["sections"].add(heads == builder.SECTIONS, f"sections out of order or extra: {heads}")

    known = builder._fact_numbers(facts)
    for _, line in lines:
        s["tags"].add(bool(builder.TAG.search(line)), f"untagged: {line}")
        if "[data]" in line:
            for n in builder._NUM.findall(line.split("[data]")[0]):
                k = n.replace(",", "")
                if len(k.replace(".", "")) < 2:
                    continue
                s["data"].add(k in known or k.rstrip("0").rstrip(".") in known, f"{n} not in facts: {line}")

    pages: dict[str, str] = {}
    for _, line in lines:
        for url in WEB_LINE.findall(line):
            if url not in pages:
                pages[url] = fetch(url)
            text = pages[url]
            if not text:
                s["web"].add(False, f"unreachable: {url} for: {_claim_text(line)}")
                continue
            verdict = judge(_claim_text(line), text)
            s["web"].add(verdict == "SUPPORTED", f"not supported by {url}: {_claim_text(line)}")

    for name in (builder.CONTEXT_FILE, builder.OVERLAY_FILE, builder.PREFILL_FILE, f"{builder.CACHE_DIR}/prompt.txt"):
        text = _read(folder / name)
        if text:
            bad = privacy.findings(text)
            s["pii"].add(not bad, f"{name}: {', '.join(bad)}")

    qs = prefill.get("questions") or {}
    for qid in builder.QUESTIONS:
        q = qs.get(qid) or {}
        ok = bool(q) and bool(str(q.get("nudge") or "").strip()) and bool(builder.SOURCE_TAG.match(str(q.get("source") or "")))
        s["prefill"].add(ok, f"{qid}: missing, no nudge or bad source")
    for qid in builder.NEVER_GUESS:
        q = qs.get(qid) or {}
        ok = (q.get("suggested") is None or str(q.get("source") or "").startswith("[web:") or q.get("source") == "[data]"
              or (q.get("source") == "[inferred]" and builder.is_estimate(q.get("suggested"))))
        s["no_guess"].add(ok, f"{qid} guessed without a citation: {q.get('suggested')}")

    jacc: dict[str, float] = {}
    if second is not None:
        md2 = _read(second / builder.CONTEXT_FILE) or _read(second / builder.CONTEXT_DRAFT_FILE)
        a, b = builder.split_sections(md), builder.split_sections(md2)
        for sec in builder.SECTIONS:
            wa = builder._words(" ".join(_claim_text(x) for x in a.get(sec, [])))
            wb = builder._words(" ".join(_claim_text(x) for x in b.get(sec, [])))
            j = len(wa & wb) / len(wa | wb) if wa | wb else 1.0
            jacc[sec] = round(j, 2)
            s["stability"].add(j >= STABLE_JACCARD, f"{sec}: Jaccard {j:.2f}")

    tags = {"data": md.count("[data]"), "web": len(WEB_LINE.findall(md)), "inferred": md.count("[inferred]"),
            "owner": md.count("[owner]")}
    return {"scores": s, "jaccard": jacc, "tags": tags, "claims": len(lines), "pages_fetched": len(pages)}


def gemini_judge() -> tuple[Judge, list]:
    """A Flash judge, plus a list that collects its usage for the ledger."""
    from google import genai
    from google.genai import types

    from munim_context import llm as llm_mod
    key = llm_mod.api_key()
    if not key:
        raise RuntimeError("no GEMINI_API_KEY")
    client = genai.Client(api_key=key)
    usages: list = []

    def judge(claim: str, page: str) -> str:
        r = client.models.generate_content(
            model=llm_mod.JUDGE_MODEL,
            contents=f"PAGE TEXT:\n{page[:12000]}\n\nCLAIM: {claim}\n\nDoes the page text support the claim? "
                     "Answer with one word: SUPPORTED or UNSUPPORTED.",
            config=types.GenerateContentConfig(max_output_tokens=2000))
        usages.append(llm_mod.usage_from(r.usage_metadata, llm_mod.JUDGE_MODEL, 0))
        return "SUPPORTED" if "UNSUPPORTED" not in (r.text or "").upper() and "SUPPORTED" in (r.text or "").upper() else "UNSUPPORTED"
    return judge, usages


def report(name: str, res: dict, judge_name: str) -> str:
    sc = res["scores"]
    rows = "\n".join(f"| {k} | {v} |" for k, v in sc.items() if v.total)
    fails = [f"- {k}: {f}" for k, v in sc.items() for f in v.failures]
    jac = ", ".join(f"{k}: {v}" for k, v in res["jaccard"].items())
    return (f"### {name}\n\nClaims: {res['claims']} · tags: {res['tags']} · web pages fetched: {res['pages_fetched']} "
            f"; web judge: {judge_name}\n\n| check | passed |\n|---|---|\n{rows}\n"
            + (f"\nStability (Jaccard per section vs the second run): {jac}\n" if jac else "")
            + ("\nFailures:\n" + "\n".join(fails) + "\n" if fails else "\nNo failures.\n"))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m munim_context.evaluate")
    ap.add_argument("folder")
    ap.add_argument("second", nargs="?")
    ap.add_argument("--judge", choices=["gemini", "overlap"], default="gemini")
    ap.add_argument("--tenant", help="for the judge's ledger rows")
    a = ap.parse_args(argv)
    judge, judge_name, usages = overlap_judge, "word overlap", []
    if a.judge == "gemini":
        try:
            judge, usages = gemini_judge()
            judge_name = "gemini (" + __import__("munim_context.llm", fromlist=["x"]).JUDGE_MODEL + ")"
        except Exception as e:  # noqa: BLE001
            print(f"[eval] Gemini judge unavailable ({type(e).__name__}); using word overlap")
    res = evaluate(Path(a.folder), judge=judge, second=Path(a.second) if a.second else None)
    print(report(Path(a.folder).name, res, judge_name))
    if usages and a.tenant:
        from munim_context import llm as llm_mod
        tot = llm_mod.Usage(model=llm_mod.JUDGE_MODEL)
        for u in usages:
            for f in ("input_tokens", "cached_tokens", "tool_prompt_tokens", "output_tokens", "thinking_tokens", "calls"):
                setattr(tot, f, getattr(tot, f) + getattr(u, f))
        row = llm_mod.record(a.tenant, tot, status="ok", requested_model=llm_mod.JUDGE_MODEL, name="business-context-eval")
        print(f"[eval] judge cost ${row['cost_usd']:.4f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
