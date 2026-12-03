#!/usr/bin/env python3
"""Record an immutable owner stage using its authenticated QA receipt."""
import datetime
import hashlib
import json
import re
import sys
from pathlib import Path


def write_manifest(root, release, backup, previous):
    root = root.resolve()
    qa = json.loads((backup / "core-qa.json").read_text())
    fingerprint = qa.get("schemaFingerprint")
    if (
        qa.get("qa") != "passed"
        or qa.get("release") != str(root)
        or qa.get("authenticatedMcp") is not True
        or not isinstance(fingerprint, str)
        or not re.fullmatch(r"[0-9a-f]{20}", fingerprint)
    ):
        raise ValueError("Missing authenticated MCP schema evidence for the staged release")

    assets = {
        item.relative_to(root).as_posix(): hashlib.sha256(item.read_bytes()).hexdigest()
        for item in root.rglob("*")
        if item.is_file() and "node_modules" not in item.relative_to(root).parts
        and item.name not in ("release-manifest.json", "source-tree.tar.gz")
    }
    dist_checksums = "".join(
        f"{name} {digest}\n" for name, digest in sorted(assets.items()) if name.startswith("dist/")
    )
    build = json.loads((root / "dist/build-info.json").read_text())
    manifest = {
        "release": release,
        "sourceRevision": build["revision"],
        "sourceDirty": build["dirty"],
        "sourceFingerprint": build["sourceFingerprint"],
        "toolSchemaFingerprint": fingerprint,
        "distSha256": hashlib.sha256(dist_checksums.encode()).hexdigest(),
        "distHashMethod": "sha256 of sorted dist/ relative paths and file SHA-256 digests, newline separated",
        "assets": assets,
        "previousRelease": previous.name,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "qa": "verified full supported regression, package/ingress/authenticated smoke",
        "qaLog": str(backup / "qa.log"),
    }
    (root / "release-manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print("PROMOTION_PACKAGED", release, "assets", len(assets), "sha", build["revision"][:12])


if __name__ == "__main__":
    stage_dir, release_id, backup_dir, previous_dir = sys.argv[1:]
    write_manifest(Path(stage_dir), release_id, Path(backup_dir), Path(previous_dir))
