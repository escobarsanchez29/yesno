#!/usr/bin/env python3
"""Deploy the YesNo BTC-rounds Worker (free tier) — public read endpoint
for the current BTC up/down 15-minute round (§21 item 5).

Steps:
  0. Read the workers.dev subdomain for the account.
  1. Create (or reuse) the KV namespace `yesno-rounds` for the round pointer.
  2. Upload worker/rounds-worker.mjs as script `yesno-rounds`, with
     - KV binding ROUNDS -> the namespace
     - compatibility_date 2026-11-01 (no nodejs_compat needed: no deps)
  3. Enable workers.dev and print its URL.
  4. Write hidden_files/rounds-config.json {kvNamespaceId, workerUrl}
     for scripts/btc-rounds.cjs (it publishes the current round via the KV API).

Auth: the Cloudflare API token comes from the registered custom.cloudflare
credential via the authd surrogate — the real token never appears here,
in arguments, or in logs. No secrets are set on this Worker (read-only).
"""
import json
import os
import sys

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call, multipart as cf_multipart  # noqa: E402

ACCOUNT_ID = "13a5f9f908aca750207ac3d4c96670ad"
SCRIPT_NAME = "yesno-rounds"
KV_TITLE = "yesno-rounds"
GOAL = os.path.expanduser("~/workspace/goals/solana-perps-prediction-markets-hackathon")
WORKER = os.path.join(GOAL, "yesno/worker/rounds-worker.mjs")
CONFIG = os.path.join(GOAL, "hidden_files/rounds-config.json")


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

    # 2. Upload the worker script with the KV binding.
    with open(WORKER, "rb") as fh:
        bundle = fh.read()
    metadata = json.dumps(
        {
            "main_module": "worker.mjs",
            "compatibility_date": "2026-11-01",
            "bindings": [
                {"type": "kv_namespace", "name": "ROUNDS", "namespace_id": ns_id},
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

    # 3. Enable workers.dev.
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

    # 4. Config for the rounds script (never in the repo).
    os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
    with open(CONFIG, "w") as fh:
        json.dump(
            {"kvNamespaceId": ns_id, "workerUrl": url, "accountId": ACCOUNT_ID},
            fh,
            indent=2,
        )
    print("wrote", CONFIG)


if __name__ == "__main__":
    main()
