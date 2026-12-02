#!/usr/bin/env python3
"""Deploy the YesNo static export (out/) to Cloudflare Pages: yesno.pages.dev.

Direct-upload flow (no wrangler, no Node toolchain for deploy):
  1. POST /accounts/{acct}/pages/projects/{project}/upload-token (API token)
     -> short-lived JWT
  2. POST /pages/assets/check-missing (JWT) -> hashes not yet stored
  3. POST /pages/assets/upload (JWT) -> upload missing files (batched)
  4. POST /pages/assets/upsert-hashes (JWT)
  5. POST /accounts/{acct}/pages/projects/{project}/deployments (API token,
     multipart manifest + branch=main) -> production deployment
  6. Poll the deployment until file_count > 0 and stage = success.

Asset hash (wrangler's hashFile): blake3(base64(bytes) + ext).hex()[:32].

Auth: the Cloudflare API token comes from the registered custom.cloudflare
credential via the authd surrogate (see cf.py) — the real token never
appears here, in arguments, or in logs. The upload JWT is short-lived and
kept only in memory.

Usage:
  python3 scripts/deploy-pages.py [--dir out] [--project yesno]
"""
import base64
import hashlib
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.expanduser("~/workspace/custom-connectors/custom.cloudflare/bin"))
from cf import call as cf_call, multipart as cf_multipart  # noqa: E402

import blake3  # noqa: E402

ACCOUNT_ID = "13a5f9f908aca750207ac3d4c96670ad"
BASE = "https://api.cloudflare.com/client/v4"
OUT_DIR = "out"
PROJECT = "yesno"

# Next build metadata — not site content, never upload.
SKIP_SUFFIXES = (".txt",)
SKIP_NAMES = {"_headers", "_redirects", "_routes.json", "_worker.js"}


def cf_hash(data: bytes, rel_path: str) -> str:
    ext = os.path.splitext(rel_path)[1][1:]
    b64 = base64.b64encode(data)
    return blake3.blake3(b64 + ext.encode("ascii")).hexdigest()[:32]


def collect(out_dir):
    """Walk out_dir -> {"/rel/path": (hash, size, bytes)}."""
    files = {}
    for root, _dirs, names in os.walk(out_dir):
        for name in names:
            if name in SKIP_NAMES or name.endswith(SKIP_SUFFIXES):
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, out_dir).replace(os.sep, "/")
            with open(full, "rb") as fh:
                data = fh.read()
            files["/" + rel] = (cf_hash(data, rel), len(data), data)
    return files


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def jwt_call(method, path, jwt, body=None):
    req = urllib.request.Request(BASE + path, method=method)
    req.add_header("Authorization", f"Bearer {jwt}")
    if body is not None:
        req.data = body
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            data = json.loads(e.read().decode("utf-8"))
        except Exception:
            data = {"raw": "unreadable error body"}
        return e.code, data


def content_type(path):
    ctype, _ = mimetypes.guess_type(path)
    return ctype or "application/octet-stream"


def main():
    out_dir = OUT_DIR
    project = PROJECT
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a == "--dir" and i + 1 < len(args):
            out_dir = args[i + 1]
        if a == "--project" and i + 1 < len(args):
            project = args[i + 1]

    files = collect(out_dir)
    print(f"collected {len(files)} files, {sum(v[1] for v in files.values())} bytes")
    # Pages deployment manifest: path -> hash STRING (wrangler's upload()
    # returns Object.fromEntries(... => [`/${fileName}`, file.hash])).
    # NOTE: the Workers assets manifest shape {hash, size} is WRONG here —
    # sending objects makes the API store "" for every file and the site 500s.
    manifest = {p: h for p, (h, _s, _d) in files.items()}

    # 0. Ensure the project exists.
    status, data = cf_call("GET", f"/accounts/{ACCOUNT_ID}/pages/projects/{project}")
    if status == 404:
        status, data = cf_call(
            "POST",
            f"/accounts/{ACCOUNT_ID}/pages/projects",
            json.dumps({"name": project, "production_branch": "main"}).encode(),
            "application/json",
        )
        print("create project:", status, json.dumps(data)[:500])
        if not (200 <= status < 300):
            print("FAILED to create project")
            return 1
    elif not (200 <= status < 300):
        print("FAILED to read project:", status, json.dumps(data)[:500])
        return 1
    else:
        print("project exists:", data["result"].get("subdomain"))
    # The assigned *.pages.dev subdomain (may carry a suffix when the plain
    # name is taken by another account — e.g. yesno-1yu.pages.dev).
    subdomain = data["result"].get("subdomain") or f"{project}.pages.dev"

    # 1. Upload token (JWT). The endpoint is a GET (POST returns 405).
    status, data = cf_call(
        "GET",
        f"/accounts/{ACCOUNT_ID}/pages/projects/{project}/upload-token",
    )
    if not (200 <= status < 300):
        print("FAILED upload-token:", status, json.dumps(data)[:500])
        return 1
    jwt = data["result"]["jwt"]
    print("upload-token OK")

    all_hashes = sorted({h for h, _s, _d in files.values()})

    # 2. Check which hashes are already stored.
    missing = set(all_hashes)
    status, data = jwt_call(
        "POST", "/pages/assets/check-missing", jwt,
        json.dumps({"hashes": all_hashes}).encode(),
    )
    if 200 <= status < 300 and isinstance(data.get("result"), list):
        missing = set(data["result"])
        print(f"check-missing: {len(missing)} of {len(all_hashes)} not stored yet")
    else:
        print("check-missing unavailable, uploading all:", status)

    # 3. Upload missing files, batched.
    to_upload = [(p, h, s, d) for p, (h, s, d) in files.items() if h in missing]
    BATCH = 50
    for i in range(0, len(to_upload), BATCH):
        batch = to_upload[i:i + BATCH]
        payload = [
            {
                "key": h,
                "value": base64.b64encode(d).decode("ascii"),
                "base64": True,
                "metadata": {"contentType": content_type(p)},
            }
            for p, h, _s, d in batch
        ]
        status, data = jwt_call(
            "POST", "/pages/assets/upload", jwt, json.dumps(payload).encode()
        )
        print(f"upload batch {i // BATCH + 1}: {len(batch)} files -> HTTP {status}")
        if not (200 <= status < 300):
            print(json.dumps(data)[:1000])
            return 1

    # 4. Upsert hashes.
    status, data = jwt_call(
        "POST", "/pages/assets/upsert-hashes", jwt,
        json.dumps({"hashes": all_hashes}).encode(),
    )
    print("upsert-hashes:", status)
    if not (200 <= status < 300):
        print(json.dumps(data)[:500])
        return 1

    # 5. Create the deployment (production, branch main).
    ctype, body = cf_multipart(
        [
            ("manifest", None, "application/json",
             json.dumps(manifest, separators=(",", ":")).encode()),
            ("branch", None, "text/plain", b"main"),
        ]
    )
    status, data = cf_call(
        "POST",
        f"/accounts/{ACCOUNT_ID}/pages/projects/{project}/deployments",
        body,
        ctype,
    )
    print("create deployment:", status)
    if not (200 <= status < 300):
        print(json.dumps(data)[:1000])
        return 1
    dep = data["result"]
    dep_id = dep["id"]
    print("deployment id:", dep_id, "url:", dep.get("url"))

    # 6. Poll until the deployment has files and a final stage.
    for attempt in range(30):
        time.sleep(5)
        status, data = cf_call(
            "GET",
            f"/accounts/{ACCOUNT_ID}/pages/projects/{project}/deployments/{dep_id}",
        )
        if not (200 <= status < 300):
            print("poll failed:", status)
            continue
        r = data["result"]
        stage = (r.get("latest_stage") or {}).get("status")
        files_map = r.get("files") or {}
        print(f"poll {attempt + 1}: stage={stage} files={len(files_map)}")
        # The single-deployment GET does not return file_count; stage=success
        # plus a non-empty files map (path -> hash) is the success signal.
        if stage in ("success", "idle") and files_map:
            print(json.dumps({
                "ok": True,
                "url": f"https://{subdomain}",
                "deployment_url": r.get("url"),
                "deployment_id": dep_id,
                "file_count": len(files_map),
                "stage": stage,
            }, indent=2))
            with open(os.path.expanduser(
                "~/workspace/goals/solana-perps-prediction-markets-hackathon/"
                "hidden_files/deploy-2026-12-02.json"), "w") as fh:
                json.dump({
                    "project": project,
                    "url": f"https://{subdomain}",
                    "deployment_id": dep_id,
                    "deployment_url": r.get("url"),
                    "file_count": len(files_map),
                    "stage": stage,
                    "created_on": r.get("created_on"),
                }, fh, indent=2)
            return 0
    print("deployment did not reach success stage in time")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
