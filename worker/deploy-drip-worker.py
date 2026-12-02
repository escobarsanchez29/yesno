#!/usr/bin/env python3
"""Deploy the YesNo SOL-drip Cloudflare Worker (free tier).

Steps:
  0. Read the workers.dev subdomain for the account.
  1. Create (or reuse) the KV namespace `yesno-drip` for drip records.
  2. Upload worker/dist/drip-worker.mjs as script `yesno-drip`, with
     - KV binding DRIPPED -> the namespace
     - plain-text var ALLOWED_ORIGIN = https://yesno-market.pages.dev
     - compatibility_flags ["nodejs_compat"] (for @solana/web3.js Buffer etc.)
  3. Set the FUNDER_SECRET Worker secret from hidden_files/funder-keystore.json
     (read from disk, never printed, never in the repo).
  4. Enable workers.dev for the script and print its URL.

Auth: the Cloudflare API token comes from the registered custom.cloudflare
credential via the authd surrogate — the real token never appears here,
in arguments, or in logs. The funder secret is only ever sent to the
Cloudflare secrets endpoint, never logged.
"""
import json
import os
import sys

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call, multipart as cf_multipart  # noqa: E402

ACCOUNT_ID = "13a5f9f908aca750207ac3d4c96670ad"
SCRIPT_NAME = "yesno-drip"
KV_TITLE = "yesno-drip"
ALLOWED_ORIGIN = "https://yesno-market.pages.dev"
GOAL = os.path.expanduser("~/workspace/goals/solana-perps-prediction-markets-hackathon")
BUNDLE = os.path.join(GOAL, "yesno/worker/dist/drip-worker.mjs")
KEYSTORE = os.path.join(GOAL, "hidden_files/funder-keystore.json")


def fail(msg, data=None):
    print("FAILED:", msg)
    if data is not None:
        print(json.dumps(data)[:800])
    sys.exit(1)


def main():
    # 0. workers.dev subdomain.
    status, data = cf_call("GET", f"/accounts/{ACCOUNT_ID}/workers/subdomain")
    if not (200 <= status < 300):
        fail("read workers subdomain", data)
    subdomain = data["result"].get("subdomain")
    print("workers.dev subdomain:", subdomain)

    # 1. KV namespace (reuse if it already exists).
    status, data = cf_call("GET", f"/accounts/{ACCOUNT_ID}/storage/kv/namespaces")
    if not (200 <= status < 300):
        fail("list KV namespaces", data)
    ns_id = None
    for ns in data.get("result", []):
        if ns.get("title") == KV_TITLE:
            ns_id = ns["id"]
            break
    if ns_id:
        print("KV namespace exists:", ns_id)
    else:
        status, data = cf_call(
            "POST",
            f"/accounts/{ACCOUNT_ID}/storage/kv/namespaces",
            json.dumps({"title": KV_TITLE}).encode(),
            "application/json",
        )
        if not (200 <= status < 300):
            fail("create KV namespace", data)
        ns_id = data["result"]["id"]
        print("KV namespace created:", ns_id)

    # 2. Upload the worker script with bindings.
    with open(BUNDLE, "rb") as fh:
        bundle = fh.read()
    # NOTE (§17.4): the DripLock Durable Object was registered ONCE with
    # migrations new_tag "v1", step new_sqlite_classes ["DripLock"]
    # (2 Dec 2026, free plan requires the sqlite variant). A migration tag
    # can only ever be applied once — do NOT re-add "migrations" here.
    # The DO binding below must stay in EVERY upload, or the Worker
    # loses its lock.
    metadata = json.dumps(
        {
            "main_module": "worker.mjs",
            "compatibility_date": "2026-11-01",
            "compatibility_flags": ["nodejs_compat"],
            "bindings": [
                {"type": "kv_namespace", "name": "DRIPPED", "namespace_id": ns_id},
                {"type": "durable_object_namespace", "name": "DRIP_LOCK", "class_name": "DripLock"},
                {"type": "plain_text", "name": "ALLOWED_ORIGIN", "text": ALLOWED_ORIGIN},
            ],
        }
    ).encode()
    ctype, body = cf_multipart(
        [
            ("metadata", None, "application/json", metadata),
            ("worker.mjs", "worker.mjs", "application/javascript+module", bundle),
        ]
    )
    status, data = cf_call(
        "PUT", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}", body, ctype
    )
    if not (200 <= status < 300):
        fail("upload worker script", data)
    print("worker script uploaded:", data["result"].get("id"))

    # 3. FUNDER_SECRET — read from the keystore, send only to the secrets API.
    with open(KEYSTORE) as fh:
        keystore = json.load(fh)
    secret = keystore["secretKeyBase58"]
    print("funder address:", keystore["address"])
    status, data = cf_call(
        "PUT",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/secrets",
        json.dumps({"name": "FUNDER_SECRET", "text": secret, "type": "secret_text"}).encode(),
        "application/json",
    )
    if not (200 <= status < 300):
        fail("set FUNDER_SECRET", data)
    print("FUNDER_SECRET set (value never logged)")

    # 4. Enable workers.dev.
    status, data = cf_call(
        "POST",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/subdomain",
        json.dumps({"enabled": True}).encode(),
        "application/json",
    )
    if not (200 <= status < 300):
        fail("enable workers.dev subdomain", data)
    url = f"https://{SCRIPT_NAME}.{subdomain}.workers.dev"
    print(json.dumps({"ok": True, "url": url, "kv_namespace_id": ns_id}, indent=2))


if __name__ == "__main__":
    main()
