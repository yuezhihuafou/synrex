import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/write-owner-release-manifest.py"


class OwnerReleaseManifestTests(unittest.TestCase):
    def test_records_only_authenticated_schema_from_the_same_stage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            stage, backup = root / "stage", root / "backup"
            (stage / "dist").mkdir(parents=True)
            backup.mkdir()
            (stage / "dist/build-info.json").write_text(json.dumps({
                "revision": "a" * 40, "dirty": False, "sourceFingerprint": "build",
            }))
            receipt = {"release": str(stage), "qa": "passed", "authenticatedMcp": True,
                       "schemaFingerprint": "abc12" * 4}

            def run(changes):
                (backup / "core-qa.json").write_text(json.dumps({**receipt, **changes}))
                return subprocess.run(
                    [sys.executable, str(SCRIPT), str(stage), "candidate", str(backup), str(root / "old")],
                    capture_output=True, text=True, timeout=5,
                )

            manifest = stage / "release-manifest.json"
            for changes in ({"release": str(root / "other")}, {"authenticatedMcp": False},
                            {"schemaFingerprint": ""}, {"qa": "failed"}):
                with self.subTest(changes=changes):
                    self.assertNotEqual(run(changes).returncode, 0)
                    self.assertFalse(manifest.exists())
            result = run({})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(manifest.read_text())["toolSchemaFingerprint"], receipt["schemaFingerprint"])
