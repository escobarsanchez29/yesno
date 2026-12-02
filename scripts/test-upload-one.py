#!/usr/bin/env python3
"""Isolated test: upload ONE file (out/index.html) via the Pages direct-upload
flow and verify check-missing flips from missing -> present."""
import base64
import json
import sys
import os

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call

import blake3

ACCOUNT_ID = "13a5f9f908aca750207ac3d4c96670ad"
BASE = "https://api.cloudflare.com/client/v4"


def cf_hash(data: bytes, rel_path: str) -> str:
    ext = os.path.splitext(rel_path)[1][1:]
    return blake3.blake3(base64.b64encode(data) + ext.encode("ascii")).hexdigest()[:32]


def jwt_call(method, path, jwt, body=None):
    import urllib.request
    import urllib.error

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            raise RuntimeError("redirect refused")

    req = urllib.request.Request(BASE + path, method=method)
    req.add_header("Authorization", f"Bearer {jwt}")
    if body is not None:
        req.data = body
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            data = json.loads(e.read().decode("utf-8"))
        except Exception:
            data = {"raw": "unreadable"}
        return e.code, data


data = open("out/index.html", "rb").read()
h = cf_hash(data, "index.html")
print("hash:", h, "size:", len(data))

status, d = cf_call("GET", f"/accounts/{ACCOUNT_ID}/pages/projects/yesno/upload-token")
jwt = d["result"]["jwt"]
print("token OK")

status, d = jwt_call("POST", "/pages/assets/check-missing", jwt,
                     json.dumps({"hashes": [h]}).encode())
print("check-missing before:", status, json.dumps(d)[:300])

payload = [{"key": h, "value": base64.b64encode(data).decode(),
            "base64": True, "metadata": {"contentType": "text/html"}}]
status, d = jwt_call("POST", "/pages/assets/upload", jwt, json.dumps(payload).encode())
print("upload:", status, json.dumps(d)[:800])

status, d = jwt_call("POST", "/pages/assets/check-missing", jwt,
                     json.dumps({"hashes": [h]}).encode())
print("check-missing after upload:", status, json.dumps(d)[:300])

status, d = jwt_call("POST", "/pages/assets/upsert-hashes", jwt,
                     json.dumps({"hashes": [h]}).encode())
print("upsert:", status, json.dumps(d)[:300])

status, d = jwt_call("POST", "/pages/assets/check-missing", jwt,
                     json.dumps({"hashes": [h]}).encode())
print("check-missing after upsert:", status, json.dumps(d)[:300])
