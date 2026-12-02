"""Deliver an exported brand folder to the Munim instance that serves it, then tell it to reload.

Config (env, never the repo; .env.example lists the names):

    MUNIM_DELIVERY   JSON, per tenant id or "*" for every tenant:
        {"t_pilot": {"kind": "s3", "endpoint": "https://fly.storage.tigris.dev",
                        "bucket": "munim-brands", "prefix": "dev", "region": "auto",
                        "reloadUrl": "https://munim-dev.fly.dev/api/brand/refresh"}}
      kind "folder": {"path": "<brands root Munim reads>"}: copy into <path>/<tenant>/ (a
                     shared volume, or a local Munim checkout's brand folder root)
      kind "s3":     an S3-compatible bucket (Tigris, R2, S3): content-addressed objects plus a
                     pointer written last (below)
      kind "none":   the export already is where Munim reads it (MUNIM_BRANDS_ROOT is its
                     folder); only the reload is sent
    MUNIM_DELIVERY_ACCESS_KEY_ID / MUNIM_DELIVERY_SECRET_ACCESS_KEY   the bucket's keys
    MUNIM_BRAND_REFRESH_TOKEN   bearer for `reloadUrl` (Munim's POST /api/brand/refresh)

No entry for a tenant: nothing is delivered (the export stays in the brands root).

Bucket layout, under `<prefix>/<tenant>/`:

    objects/<sha256>     one object per file content; a refresh uploads only new contents
    current.json         {"version": 1, "brand_id", "export_id", "generated_at",
                          "files": {"v3/fact_order_line.parquet": {"sha256", "bytes"}, ...,
                                    "brand.json": {...}, "capabilities.json": {...}},
                          "derived": "munim" | "local" | "off",
                          "changed": ["sales_sku_day", ...] | null,
                          "previous_export_id": "..." | null}

`derived` "munim" (export.py "derived on Munim"): v3/ holds the base tables only and Munim
builds the derived ones when it installs (Munim brand_build.py); `changed` = the v3 tables whose
files differ from the previous current.json's (null when there is none), for Munim's
`build_derived.py --changed`. Munim checks it against its own record of the last install.
A folder / none delivery cannot defer: Munim builds only on an install from the bucket.

`current.json` is written after every object it names, so a reader never sees a pointer to a
missing object. Delivered: the exporter's entries (v3/, brand.json, capabilities.json) and,
since 7-Oct-2026, the brand's semantic notes (NOTE_FILES, below); `v3/.export/` (the
exporter's own state) stays behind. Munim's POST /api/brand/refresh reads current.json,
installs the files whose sha256 it lacks (swapping v3/ in one rename) and reloads.

Semantic notes (7-Oct-2026). `semantic_overlay.json` (gotchas, value dictionary, sample
questions) and `business_context.md` travel with the export, so Munim's Ask reads what the
context builder (munim_context/builder.py) wrote here, with no manual copy. **d2c's brand
folder is the source of truth for both**: Munim backs up a hand-edited copy it replaces.
- Only the CURRENT files, by the builder's own notion: it writes `business_context.md` until a
  person marks it REVIEWED and its drafts to `business_context.draft.md` after that, and it
  writes `semantic_overlay.draft.json` instead when someone edited the overlay since its last
  write (`.context/overlay.last.json`). So the two plain names are always the reviewed or
  current version; `*.draft.*` files are never delivered.
- An overlay that does not parse as a JSON object, or a file over NOTE_MAX_BYTES, is left out
  (logged), so Munim keeps what it has. A tenant with neither file delivers none, and Munim
  never removes its copy because a delivery lacks one.
- `data_incidents.json` (the data incident register's export, 9-Oct-2026) rides the same pointer:
  checked as a JSON object, capped at 1 MB, never backed up when replaced; a Munim that predates
  it reads only the two note names from notes.json and ignores it.
- They are content-addressed like every other file, so they upload only when they change, and
  they are not v3 tables (`changed` never names them: Munim's derived build ignores them).
- **Backward compatible (s3)**: they are NOT listed in `current.json` (a Munim whose install
  predates notes refuses any path but v3/, brand.json and capabilities.json, which would fail
  every refresh). They have their own pointer, `<prefix>/<tenant>/notes.json`
  `{"version": 1, "brand_id", "files": {"semantic_overlay.json": {"sha256", "bytes"}, ...}}`,
  written before `current.json`; a Munim that knows notes reads it beside current.json and
  installs them with the rest, an older one never looks. A failure while publishing the notes
  is logged and reported (`notes.error`) and never fails the data delivery.

The S3 calls are signed here (AWS Signature V4, path-style addresses) with httpx, so the
data service needs no SDK.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import shutil
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

import logging

import httpx

from tenancy import check_tenant

from .export import STATE_DIR

OWNED_FILES = ("brand.json", "capabilities.json")
OVERLAY_FILE = "semantic_overlay.json"
CONTEXT_FILE = "business_context.md"
# The data incident register's export (incidents_file.py, 9-Oct-2026): travels in notes.json too, so
# a Munim that predates it never sees it (its notes reader takes only the names it knows); never
# backed up on replace (d2c rebuilds it every export).
INCIDENTS_FILE = "data_incidents.json"
NOTE_FILES = (OVERLAY_FILE, CONTEXT_FILE, INCIDENTS_FILE)       # never their .draft.* siblings
NOTE_MAX_BYTES = {OVERLAY_FILE: 4 * 1024 * 1024, CONTEXT_FILE: 256 * 1024,
                  INCIDENTS_FILE: 1024 * 1024}   # Munim's caps (brand_install.py)

log = logging.getLogger("data.munim")


class DeliveryError(RuntimeError):
    pass


def config_for(tenant_id: str, env: dict | None = None) -> dict | None:
    env = os.environ if env is None else env
    raw = (env.get("MUNIM_DELIVERY") or "").strip()
    if not raw:
        return None
    try:
        doc = json.loads(raw)
    except ValueError as e:
        raise DeliveryError("MUNIM_DELIVERY is not valid JSON") from e
    if not isinstance(doc, dict):
        raise DeliveryError("MUNIM_DELIVERY must be a JSON object of tenant id -> target")
    cfg = doc.get(tenant_id) or doc.get("*")
    if cfg is None:
        return None
    if not isinstance(cfg, dict) or cfg.get("kind") not in ("folder", "s3", "none"):
        raise DeliveryError(f"MUNIM_DELIVERY for {tenant_id}: kind must be folder, s3 or none")
    return cfg


def _sha(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def note_problem(name: str, path: Path) -> str | None:
    """Why a semantic-notes file must not be delivered, or None when it may."""
    size = path.stat().st_size
    if size > NOTE_MAX_BYTES[name]:
        return f"{size} bytes, over the {NOTE_MAX_BYTES[name]}-byte cap"
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as e:
        return f"unreadable ({type(e).__name__})"
    if name in (OVERLAY_FILE, INCIDENTS_FILE):
        try:
            doc = json.loads(text)
        except ValueError:
            return "not valid JSON"
        if not isinstance(doc, dict):
            return "not a JSON object"
    elif not text.strip():
        return "empty"
    return None


def note_files(brand_dir: Path) -> dict[str, Path]:
    """The brand's current semantic notes that may travel (module docstring): the plain names
    only, each checked by note_problem. {} when the brand has none."""
    out: dict[str, Path] = {}
    for name in NOTE_FILES:
        p = brand_dir / name
        if not p.is_file():
            continue
        why = note_problem(name, p)
        if why:
            log.warning("munim delivery %s: %s not delivered: %s", brand_dir.name, name, why)
            continue
        out[name] = p
    return out


def brand_files(brand_dir: Path, *, notes: bool = True) -> dict[str, Path]:
    """{relative POSIX path: file}: every file under v3/ except the exporter's state, plus
    brand.json and capabilities.json, plus (`notes`) the current semantic notes (note_files).
    Nothing else in the folder (other workstreams' files, drafts)."""
    out: dict[str, Path] = {}
    v3 = brand_dir / "v3"
    for p in sorted(v3.rglob("*")) if v3.exists() else ():
        rel = p.relative_to(brand_dir)
        if p.is_file() and STATE_DIR not in rel.parts and not p.name.startswith("."):
            out[rel.as_posix()] = p
    for name in OWNED_FILES:
        if (brand_dir / name).exists():
            out[name] = brand_dir / name
    if notes:
        out.update(note_files(brand_dir))
    return out


def derived_mode(brand_dir: Path) -> str:
    """How the export's derived tables were made: "munim" (deferred), "local" or "off"."""
    try:
        state = json.loads((brand_dir / "v3" / STATE_DIR / "state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "local"
    d = state.get("derived")
    return "munim" if d == "munim" else "local" if d is True else "off"


def _table(rel: str) -> str | None:
    """The v3 table a delivered path belongs to (None for brand.json / capabilities.json)."""
    parts = rel.split("/")
    if parts[0] != "v3" or len(parts) < 2:
        return None
    return parts[1] if len(parts) > 2 else parts[1].rsplit(".", 1)[0]


def changed_tables(files: dict, previous: dict | None) -> list[str] | None:
    """The v3 tables whose files differ between two pointers' listings (added, removed, new
    bytes). None without a previous pointer."""
    if not previous:
        return None
    before = previous.get("files") or {}
    out = set()
    for rel in set(files) | set(before):
        t = _table(rel)
        if t and (files.get(rel) or {}).get("sha256") != (before.get(rel) or {}).get("sha256"):
            out.add(t)
    return sorted(out)


def pointer(tenant_id: str, files: dict[str, Path], *, now: datetime | None = None,
            derived: str = "local", previous: dict | None = None) -> dict:
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    listing = {rel: {"sha256": _sha(p), "bytes": p.stat().st_size} for rel, p in sorted(files.items())}
    export_id = hashlib.sha256(json.dumps(listing, sort_keys=True).encode()).hexdigest()[:16]
    return {"version": 1, "brand_id": tenant_id, "export_id": export_id,
            "generated_at": now.isoformat().replace("+00:00", "Z"), "files": listing,
            "derived": derived, "changed": changed_tables(listing, previous),
            "previous_export_id": (previous or {}).get("export_id")}


# -- folder -----------------------------------------------------------------------------------
def to_folder(tenant_id: str, brand_dir: Path, dest_root: Path) -> dict:
    """Copy the exporter's entries into <dest_root>/<tenant>/: v3/ is assembled beside it and
    swapped in by rename, the JSON files are replaced; nothing else there is touched. The
    semantic notes are replaced when delivered (a differing copy there is first kept in
    `.munim/overlay-backups/`, as Munim's install does), never removed when not."""
    files = brand_files(brand_dir)
    dest = dest_root / tenant_id
    dest.mkdir(parents=True, exist_ok=True)
    tmp = dest_root / f".{tenant_id}.deliver-{secrets.token_hex(4)}"
    old = dest_root / f".{tenant_id}.deliver-old-{secrets.token_hex(4)}"
    try:
        for rel, src in files.items():
            if not rel.startswith("v3/"):
                continue
            target = tmp / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.link(src, target)
            except OSError:
                shutil.copy2(src, target)
        moved = (dest / "v3").exists()
        if moved:
            old.mkdir()
            os.replace(dest / "v3", old / "v3")
        try:
            os.replace(tmp / "v3", dest / "v3")
        except BaseException:
            if moved:
                os.replace(old / "v3", dest / "v3")
            raise
        for name in OWNED_FILES + NOTE_FILES:
            if name in files:
                if name in NOTE_FILES and name != INCIDENTS_FILE:
                    _backup_if_differs(dest, name, files[name])
                part = dest / f".{name}.tmp-{secrets.token_hex(4)}"
                shutil.copy2(files[name], part)
                os.replace(part, dest / name)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)
    return {"kind": "folder", "path": str(dest), "files": len(files)}


def _backup_if_differs(dest: Path, name: str, src: Path) -> None:
    """Keep a copy of `dest/name` before a delivery replaces it with different bytes."""
    cur = dest / name
    if not cur.is_file() or _sha(cur) == _sha(src):
        return
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    ext = ".json" if name.endswith(".json") else ".md"
    stem = "" if name == OVERLAY_FILE else f"-{name.rsplit('.', 1)[0]}"
    backups = dest / ".munim" / "overlay-backups"
    backups.mkdir(parents=True, exist_ok=True)
    shutil.copy2(cur, backups / f"{stamp}{stem}{ext}")
    log.warning("munim delivery %s: replacing a different %s; the old one is in %s", dest.name, name, backups)


# -- S3 (Signature V4) --------------------------------------------------------------------------
EMPTY_SHA = hashlib.sha256(b"").hexdigest()


def _hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def sign_v4(method: str, url: str, headers: dict[str, str], payload_sha: str, *, access_key: str,
            secret_key: str, region: str, amz_date: str, service: str = "s3") -> str:
    """The Authorization header for one request (AWS Signature Version 4). `headers` must
    hold every header to sign (host, x-amz-date, x-amz-content-sha256, ...)."""
    parts = urlsplit(url)
    canonical_uri = quote(parts.path or "/", safe="/-_.~")
    query = sorted((k, v) for k, _, v in (q.partition("=") for q in parts.query.split("&") if q))
    canonical_query = "&".join(f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in query)
    lower = {k.lower().strip(): " ".join(str(v).strip().split()) for k, v in headers.items()}
    signed = ";".join(sorted(lower))
    canonical_headers = "".join(f"{k}:{lower[k]}\n" for k in sorted(lower))
    canonical = "\n".join([method, canonical_uri, canonical_query, canonical_headers, signed, payload_sha])
    day = amz_date[:8]
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = _hmac(_hmac(_hmac(_hmac(f"AWS4{secret_key}".encode(), day), region), service), "aws4_request")
    sig = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    return f"AWS4-HMAC-SHA256 Credential={access_key}/{scope},SignedHeaders={signed},Signature={sig}"


class S3:
    """The four calls delivery needs, path-style (`<endpoint>/<bucket>/<key>`)."""

    def __init__(self, endpoint: str, bucket: str, *, access_key: str, secret_key: str, region: str = "auto",
                 client: httpx.Client | None = None):
        if not endpoint.startswith("https://") and not urlsplit(endpoint).hostname in ("127.0.0.1", "localhost"):
            raise DeliveryError("the bucket endpoint must be https")
        self.endpoint = endpoint.rstrip("/")
        self.bucket = bucket
        self.access_key, self.secret_key, self.region = access_key, secret_key, region
        self.client = client or httpx.Client(timeout=300)

    def _req(self, method: str, key: str, body: bytes = b"", content_type: str | None = None) -> httpx.Response:
        url = f"{self.endpoint}/{self.bucket}/{key}"
        amz_date = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        payload_sha = hashlib.sha256(body).hexdigest() if body else EMPTY_SHA
        headers = {"host": urlsplit(url).netloc, "x-amz-date": amz_date, "x-amz-content-sha256": payload_sha}
        if content_type:
            headers["content-type"] = content_type
        headers["authorization"] = sign_v4(method, url, headers, payload_sha, access_key=self.access_key,
                                           secret_key=self.secret_key, region=self.region, amz_date=amz_date)
        return self.client.request(method, url, headers=headers, content=body or None)

    def get(self, key: str) -> bytes | None:
        r = self._req("GET", key)
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise DeliveryError(f"GET {key}: HTTP {r.status_code}")
        return r.content

    def head(self, key: str) -> bool:
        r = self._req("HEAD", key)
        if r.status_code in (200, 404):
            return r.status_code == 200
        raise DeliveryError(f"HEAD {key}: HTTP {r.status_code}")

    def put(self, key: str, body: bytes, content_type: str) -> None:
        r = self._req("PUT", key, body, content_type)
        if r.status_code not in (200, 201, 204):
            raise DeliveryError(f"PUT {key}: HTTP {r.status_code}")


def to_s3(tenant_id: str, brand_dir: Path, cfg: dict, env: dict, *, store: S3 | None = None) -> dict:
    store = store or S3(cfg["endpoint"], cfg["bucket"], region=cfg.get("region") or "auto",
                        access_key=env.get("MUNIM_DELIVERY_ACCESS_KEY_ID") or "",
                        secret_key=env.get("MUNIM_DELIVERY_SECRET_ACCESS_KEY") or "")
    base = "/".join(p for p in (str(cfg.get("prefix") or "").strip("/"), tenant_id) if p)
    files = brand_files(brand_dir, notes=False)
    notes = _publish_notes(tenant_id, brand_dir, store, base)
    prev_raw = store.get(f"{base}/current.json")
    prev = json.loads(prev_raw) if prev_raw else {}
    doc = pointer(tenant_id, files, derived=derived_mode(brand_dir), previous=prev or None)
    if prev.get("export_id") == doc["export_id"]:
        return {"kind": "s3", "base": base, "exportId": doc["export_id"], "uploaded": 0, "unchanged": True,
                "notes": notes}
    have = {f["sha256"] for f in (prev.get("files") or {}).values()}
    uploaded = 0
    for rel, meta in doc["files"].items():
        sha = meta["sha256"]
        if sha in have:
            continue
        key = f"{base}/objects/{sha}"
        if store.head(key):
            have.add(sha)
            continue
        store.put(key, files[rel].read_bytes(), _ctype(rel))
        have.add(sha)
        uploaded += 1
    store.put(f"{base}/current.json", json.dumps(doc, indent=2).encode(), "application/json")
    return {"kind": "s3", "base": base, "exportId": doc["export_id"], "uploaded": uploaded,
            "files": len(doc["files"]), "unchanged": False, "notes": notes}


def _ctype(rel: str) -> str:
    return ("application/json" if rel.endswith(".json") else "text/markdown; charset=utf-8" if rel.endswith(".md")
            else "application/octet-stream")


def _publish_notes(tenant_id: str, brand_dir: Path, store: S3, base: str) -> dict:
    """The semantic notes' own pointer `<base>/notes.json` (module docstring), after their
    objects. Never raises: a failure is logged and returned, the data delivery goes on. A brand
    with no note publishes `files: {}` (Munim then keeps what it has)."""
    try:
        files = note_files(brand_dir)
        listing = {rel: {"sha256": _sha(p), "bytes": p.stat().st_size} for rel, p in sorted(files.items())}
        doc = {"version": 1, "brand_id": tenant_id, "files": listing}
        prev_raw = store.get(f"{base}/notes.json")
        if prev_raw and (json.loads(prev_raw).get("files") or {}) == listing:
            return {"files": sorted(listing), "uploaded": 0, "unchanged": True}
        uploaded = 0
        for rel, meta in listing.items():
            key = f"{base}/objects/{meta['sha256']}"
            if store.head(key):
                continue
            store.put(key, files[rel].read_bytes(), _ctype(rel))
            uploaded += 1
        store.put(f"{base}/notes.json", json.dumps(doc, indent=2).encode(), "application/json")
        return {"files": sorted(listing), "uploaded": uploaded, "unchanged": False}
    except Exception as e:  # noqa: BLE001 - optional: never fails the data delivery
        log.warning("munim delivery %s: semantic notes not published: %s: %s", tenant_id, type(e).__name__, e)
        return {"error": f"{type(e).__name__}: {e}"[:500]}


# -- reload -----------------------------------------------------------------------------------
def reload(cfg: dict, env: dict, tenant_id: str, *, client: httpx.Client | None = None) -> dict | None:
    url = cfg.get("reloadUrl")
    if not url:
        return None
    token = env.get("MUNIM_BRAND_REFRESH_TOKEN") or ""
    if not token:
        raise DeliveryError("reloadUrl is set but MUNIM_BRAND_REFRESH_TOKEN is not")
    c = client or httpx.Client(timeout=600)
    r = c.post(url, headers={"authorization": f"Bearer {token}"}, json={"brandId": tenant_id})
    if r.status_code not in (200, 202):
        raise DeliveryError(f"Munim reload: HTTP {r.status_code}")
    try:
        out = r.json()
    except ValueError:
        out = {}
    run_id = out.get("runId") if r.status_code == 202 and isinstance(out, dict) else None
    if run_id:
        # Munim builds in the background (its derived step): wait for its result. The polls also
        # keep Munim's machines awake while it builds (Fly stops them when idle).
        out["build"] = wait_for_build(url, token, run_id, client=c, brand_id=tenant_id)
    return out


BUILD_POLL_S = 5.0
BUILD_WAIT_S = 1800.0


def wait_for_build(reload_url: str, token: str, run_id: str, *, client: httpx.Client, brand_id: str | None = None,
                   poll_s: float | None = None, wait_s: float | None = None, sleep=time.sleep) -> dict:
    """Poll Munim's GET <reloadUrl>/<runId> until its build is done; returns the last answer.
    Five failed status calls in a row, or a build still running after BUILD_WAIT_S, give status
    "unknown" (the delivery itself succeeded, and Munim keeps building)."""
    poll_s = BUILD_POLL_S if poll_s is None else poll_s
    deadline = time.monotonic() + (BUILD_WAIT_S if wait_s is None else wait_s)
    last: dict = {"runId": run_id, "status": "unknown"}
    errors = 0
    while True:
        try:
            r = client.get(f"{reload_url.rstrip('/')}/{run_id}", headers={"authorization": f"Bearer {token}"},
                           params={"brandId": brand_id} if brand_id else None)
            if r.status_code == 200:
                last, errors = r.json(), 0
                if last.get("status") in ("ok", "failed"):
                    return last
            else:
                errors += 1
                last = {**last, "error": f"status: HTTP {r.status_code}"}
        except (httpx.HTTPError, ValueError) as e:
            errors += 1
            last = {**last, "error": f"status: {type(e).__name__}"}
        if errors >= 5 or time.monotonic() >= deadline:
            return {**last, "status": "unknown"}
        sleep(poll_s)


def deliver(tenant_id: str, brand_dir: Path, *, env: dict | None = None) -> dict | None:
    """Deliver per MUNIM_DELIVERY and reload Munim. None when the tenant has no target."""
    check_tenant(tenant_id)
    env = dict(os.environ) if env is None else env
    cfg = config_for(tenant_id, env)
    if cfg is None:
        return None
    if cfg["kind"] != "s3" and derived_mode(brand_dir) == "munim":
        raise DeliveryError(f"a {cfg['kind']} delivery needs the derived tables built here (Munim builds them only "
                            "on an install from the bucket): set MUNIM_REPO / MUNIM_PYTHON, or deliver to s3")
    if cfg["kind"] == "folder":
        out = to_folder(tenant_id, brand_dir, Path(cfg["path"]))
    elif cfg["kind"] == "s3":
        out = to_s3(tenant_id, brand_dir, cfg, env)
    else:
        out = {"kind": "none"}
    out["reload"] = reload(cfg, env, tenant_id)
    return out
