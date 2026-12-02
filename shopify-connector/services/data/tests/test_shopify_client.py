"""Client-credentials auth for Dev Dashboard apps: exchange, cache, refresh, rejection."""
import json

import httpx
import pytest

from connectors.base import ConnectorAuthError, Creds
from connectors.shopify.client import HttpTransport, parse_secret

SHOP = "real-store.myshopify.com"
CC = json.dumps({"kind": "client_credentials", "clientId": "cid", "clientSecret": "csecret"})
OK = {"data": {"shop": {"name": "Real"}}, "extensions": {"cost": {"requestedQueryCost": 2, "throttleStatus": {"currentlyAvailable": 1000, "restoreRate": 50}}}}


def _transport(handler, now=[1000.0]):
    return HttpTransport(client=httpx.Client(transport=httpx.MockTransport(handler)), sleep=lambda s: None, clock=lambda: now[0])


def test_exchanges_once_and_reuses_the_token():
    calls = {"token": 0, "gql": []}

    def handler(req: httpx.Request):
        if req.url.path == "/admin/oauth/access_token":
            calls["token"] += 1
            assert dict(x.split("=") for x in req.content.decode().split("&")) == {"grant_type": "client_credentials", "client_id": "cid", "client_secret": "csecret"}
            return httpx.Response(200, json={"access_token": f"tok{calls['token']}", "scope": "read_orders", "expires_in": 86399})
        calls["gql"].append(req.headers["X-Shopify-Access-Token"])
        return httpx.Response(200, json=OK)

    t = _transport(handler)
    t.execute(Creds(SHOP, CC), "query Shop {}", {})
    t.execute(Creds(SHOP, CC), "query Shop {}", {})
    assert calls["token"] == 1 and calls["gql"] == ["tok1", "tok1"]


def test_refreshes_once_on_401_then_succeeds():
    seq = iter([401, 200])
    minted = []

    def handler(req):
        if req.url.path == "/admin/oauth/access_token":
            minted.append(1)
            return httpx.Response(200, json={"access_token": f"tok{len(minted)}", "expires_in": 86399})
        return httpx.Response(next(seq), json=OK)

    assert _transport(handler).execute(Creds(SHOP, CC), "query Shop {}", {}) == OK
    assert len(minted) == 2


def test_rejected_client_credentials_mean_reauth():
    def handler(req):
        return httpx.Response(400, json={"error": "invalid_client"})

    with pytest.raises(ConnectorAuthError):
        _transport(handler).execute(Creds(SHOP, CC), "query Shop {}", {})


def test_legacy_token_passes_straight_through():
    assert parse_secret("shpat_abc") == {"kind": "token", "token": "shpat_abc"}
    assert "csecret" not in repr(Creds(SHOP, CC))
