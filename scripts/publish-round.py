#!/usr/bin/env python3
"""Publish the current BTC round JSON to the yesno-rounds KV namespace.

Usage: python3 scripts/publish-round.py <round-json-file> [--history <history-json-file>]
Reads hidden_files/rounds-config.json (written by deploy-rounds-worker.py)
for the KV namespace id + account id, then PUTs the file's contents as
the `current` key. With --history it also PUTs the recent-rounds list
(last 10, newest first) as the `history` key, so /positions can still
show and claim rounds that have already been replaced.
Auth via the custom.cloudflare credential surrogate — the token never
appears here, in arguments, or in logs.
"""
import json
import os
import sys

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call  # noqa: E402

GOAL = os.path.expanduser("~/workspace/goals/solana-perps-prediction-markets-hackathon")
CONFIG = os.path.join(GOAL, "hidden_files/rounds-config.json")


def put(cfg, key, body):
    status, data = cf_call(
        "PUT",
        f"/accounts/{cfg['accountId']}/storage/kv/namespaces/{cfg['kvNamespaceId']}/values/{key}",
        body,
        "application/json",
    )
    if not (200 <= status < 300):
        print(f"FAILED to publish {key}:", json.dumps(data)[:500])
        sys.exit(1)
    print(f"published {key} to KV")


def main():
    args = sys.argv[1:]
    history_file = None
    if "--history" in args:
        i = args.index("--history")
        history_file = args[i + 1]
        del args[i:i + 2]
    if len(args) != 1:
        print("usage: publish-round.py <round-json-file> [--history <history-json-file>]")
        sys.exit(2)
    with open(CONFIG) as fh:
        cfg = json.load(fh)
    with open(args[0], "rb") as fh:
        body = fh.read()
    # Validate the JSON before publishing — a broken pointer would hide
    # the live round from every visitor.
    json.loads(body.decode("utf-8"))
    # §26 — publish history BEFORE current. The Worker serves `current`
    # and `history` from two KV keys, so writing current first left a
    # window where the app saw the new round while `history` still
    # lacked the round that just ended — and in that window /positions
    # and the "Your picks" slip dropped the just-ended round (and its
    # Claim button) entirely. Writing history first narrows that window
    # to the KV propagation of the current key alone; the app also
    # remembers seen rounds (lib/useBtcRound.ts) as a second layer.
    if history_file:
        with open(history_file, "rb") as fh:
            hbody = fh.read()
        json.loads(hbody.decode("utf-8"))
        put(cfg, "history", hbody)
    put(cfg, "current", body)


if __name__ == "__main__":
    main()
