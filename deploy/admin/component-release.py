#!/usr/bin/env python3
"""Build and verify only the Linux admin component from a committed Git tree."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

FILES = ("synrex-admin", "admin_transport.py", "admin_broker.py", "admin_client.py",
         "synrex-admin.socket", "synrex-admin@.service", "admin-policy.example.json", "README.md")
COMPONENT = "admin-linux"
MANIFEST = "component-manifest.json"
VERSION = "1.1.0"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")


def manifest(revision, files):
    body = {"schema": 1, "component": COMPONENT, "version": VERSION, "protocol": 1,
            "sourceRevision": revision, "files": {name: digest(data) for name, data in files.items()}}
    return {**body, "releaseId": COMPONENT + "-" + VERSION + "-" + digest(canonical(body))[:16]}


def verify(path, expected_revision=None):
    path = Path(path)
    if path.is_symlink() or not path.is_dir():
        raise ValueError("invalid release directory")
    if set(p.name for p in path.iterdir()) != set(FILES) | {MANIFEST}:
        raise ValueError("unexpected or missing component assets")
    if any(p.is_symlink() or not p.is_file() for p in path.iterdir()):
        raise ValueError("non-regular component asset")
    data = json.loads((path / MANIFEST).read_text())
    revision = data.get("sourceRevision", "")
    if not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("invalid source revision")
    if expected_revision and expected_revision != revision:
        raise ValueError("source revision mismatch")
    expected = manifest(revision, {name: (path / name).read_bytes() for name in FILES})
    if data != expected:
        raise ValueError("manifest or content mismatch")
    return data


def build(repo, output):
    repo = Path(repo)
    git = lambda *args: subprocess.check_output(["git", "-C", str(repo), *args])
    if git("status", "--porcelain"):
        raise ValueError("source checkout must be clean")
    revision = git("rev-parse", "HEAD").decode().strip()
    files = {name: git("show", revision + ":deploy/admin/" + name) for name in FILES}
    data = manifest(revision, files)
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    target = output / data["releaseId"]
    target.mkdir()  # never overwrite an existing release
    try:
        for name, content in files.items():
            (target / name).write_bytes(content)
        (target / MANIFEST).write_bytes(canonical(data) + b"\n")
        verify(target, revision)
    except Exception:
        shutil.rmtree(target)
        raise
    return target


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    make = sub.add_parser("build")
    make.add_argument("--repo", default=".")
    make.add_argument("--output", required=True)
    check = sub.add_parser("verify")
    check.add_argument("directory")
    check.add_argument("--revision", required=True)
    args = parser.parse_args()
    try:
        if args.cmd == "build":
            print(build(args.repo, args.output))
        else:
            print(json.dumps(verify(args.directory, args.revision), sort_keys=True))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print("component release rejected: " + str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
