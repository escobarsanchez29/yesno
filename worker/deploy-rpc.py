#!/usr/bin/env python3
"""Deploy the YesNo Helius RPC proxy worker (yesno-rpc, §33).

Uploads worker/rpc-worker.mjs, sets HELIUS_API_KEY from the
HELIUS_API_KEY env var (never printed, never written to disk), enables
workers.dev, prints the URL.

Usage:
    HELIUS_API_KEY=<key> python3 worker/deploy-rpc.py

The key is the "yesno-devnet" Helius API key (Free plan). It must never
be pasted into this file, a log, a commit, or chat — env var only.
"""
import json
import os
import sys

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call, multipart as cf_multipart  # noqa: E402

ACCOUNT_ID = "13a5f9f908aca750207ac3d4c96670ad"
SCRIPT_NAME = "yesno-rpc"
GOAL = os.path.expanduser("~/workspace/goals/solana-perps-prediction-markets-hackathon")
BUNDLE = os.path.join(GOAL, "yesno/worker/rpc-worker.mjs")


def fail(msg, data=None):
    print("FAILED:", msg)
    if data is not None:
        print(json.dumps(data)[:800])
    sys.exit(1)


def main():
    key = os.environ.get("HELIUS_API_KEY")
    if not key:
        fail("HELIUS_API_KEY env var missing")

    status, data = cf_call("GET", f"/accounts/{ACCOUNT_ID}/workers/subdomain")
    if not (200 <= status < 300):
        fail("read workers subdomain", data)
    subdomain = data["result"].get("subdomain")
    print("workers.dev subdomain:", subdomain)

    with open(BUNDLE, "rb") as fh:
        bundle = fh.read()
    metadata = json.dumps(
        {
            "main_module": "worker.mjs",
            "compatibility_date": "2026-11-01",
            "bindings": [],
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

    status, data = cf_call(
        "PUT",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/secrets",
        json.dumps({"name": "HELIUS_API_KEY", "text": key, "type": "secret_text"}).encode(),
        "application/json",
    )
    if not (200 <= status < 300):
        fail("set HELIUS_API_KEY", data)
    print("HELIUS_API_KEY set (value never logged)")

    status, data = cf_call(
        "POST",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/subdomain",
        json.dumps({"enabled": True}).encode(),
        "application/json",
    )
    if not (200 <= status < 300):
        fail("enable workers.dev subdomain", data)
    url = f"https://{SCRIPT_NAME}.{subdomain}.workers.dev"
    print(json.dumps({"ok": True, "url": url}, indent=2))


if __name__ == "__main__":
    main()
