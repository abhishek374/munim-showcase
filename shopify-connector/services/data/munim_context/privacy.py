"""What may reach the LLM: aggregates and public business text, nothing personal or secret.

`scrub` masks emails, phone numbers and token-shaped strings in text fetched from the
web (a storefront's contact block). `assert_clean` is the last gate before a prompt is
sent: it raises instead of sending when anything personal or secret is still present.
"""
from __future__ import annotations

import re

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
# Indian mobiles (+91 / 0 prefix, optional separators), landlines with an STD code, and any
# international number written with a leading +
PHONE = re.compile(
    r"(?<![\w])(?:(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}"
    r"|0\d{2,4}[\s-]\d{6,8}"
    r"|\+\d{1,3}[\s-]?\d[\d\s-]{7,}\d)(?!\d)")
SECRET = re.compile(
    r"(shpat_|shpca_|shppa_|shpss_|sk-ant-|sk-[A-Za-z0-9]{16,}|EAA[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|"
    r"-----BEGIN [A-Z ]*PRIVATE KEY|xox[abp]-|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})")
# a raw Shopify customer / order GID would identify a person or an order
GID = re.compile(r"gid://shopify/(Customer|Order|MailingAddress)/\d+")


def scrub(text: str) -> str:
    text = EMAIL.sub("[email]", text)
    text = SECRET.sub("[secret]", text)
    text = GID.sub("[id]", text)
    return PHONE.sub(lambda m: "[phone]" if sum(c.isdigit() for c in m.group(0)) >= 10 else m.group(0), text)


def findings(text: str) -> list[str]:
    out = []
    if EMAIL.search(text):
        out.append("email")
    if SECRET.search(text):
        out.append("credential")
    if GID.search(text):
        out.append("customer/order id")
    if any(sum(c.isdigit() for c in m.group(0)) >= 10 for m in PHONE.finditer(text)):
        out.append("phone")
    return out


class PrivacyError(RuntimeError):
    pass


def assert_clean(text: str) -> None:
    bad = findings(text)
    if bad:
        raise PrivacyError(f"prompt blocked: it contains {', '.join(bad)}")
