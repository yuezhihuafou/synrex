import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("owner_guard", Path(__file__).with_name("owner-guard.py"))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class OwnerGuardTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.manifest = self.root / "release-manifest.json"
        (self.root / "dist").mkdir()
        self.valid = {"sourceDirty": False, "sourceRevision": "a" * 40, "assets": {}}
        for name in ("cli.js", "server.js", "build-info.json"):
            (self.root / "dist" / name).write_bytes(b"test")
            self.valid["assets"]["dist/" + name] = hashlib.sha256(b"test").hexdigest()

    def test_missing(self):
        with self.assertRaisesRegex(RuntimeError, "manifest_missing"):
            guard.verify_release(self.root)

    def test_symlink_including_dangling(self):
        self.manifest.symlink_to(self.root / "absent")
        with self.assertRaisesRegex(RuntimeError, "manifest_symlink"):
            guard.verify_release(self.root)

    def test_directory(self):
        self.manifest.mkdir()
        with self.assertRaisesRegex(RuntimeError, "manifest_not_file"):
            guard.verify_release(self.root)

    def test_parse_error(self):
        for data in (b"{", b"\xff"):
            self.manifest.write_bytes(data)
            with self.assertRaisesRegex(RuntimeError, "manifest_parse_error"):
                guard.verify_release(self.root)

    def test_invalid(self):
        for data in ([], None, {}, {**self.valid, "sourceDirty": True},
                     {**self.valid, "sourceRevision": 42}, {**self.valid, "assets": []},
                     {**self.valid, "assets": {"dist/cli.js": "x"}}):
            with self.subTest(data=data):
                self.manifest.write_text(json.dumps(data))
                with self.assertRaisesRegex(RuntimeError, "manifest_invalid"):
                    guard.verify_release(self.root)

    def test_valid_and_checksum_failure(self):
        self.manifest.write_text(json.dumps(self.valid))
        self.assertEqual(guard.verify_release(self.root)["revision"], "a" * 12)
        (self.root / "dist/cli.js").write_text("changed")
        with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
            guard.verify_release(self.root)

    def test_independent_health_dimensions(self):
        args = argparse.Namespace(owner_service="owner", tunnel_service="tunnel", ingress_service=None,
                                  state_dir=self.root, backup_dir=self.root, max_backup_age_hours=48,
                                  local_port=1, public_url="https://example.test")
        def response(url):
            if "authorization-server" in url:
                return {"issuer": args.public_url}
            if "protected-resource" in url:
                return {"resource": args.public_url + "/mcp"}
            return {"status": "ok"}
        with patch.object(guard, "service_active"), patch.object(guard, "check_db"), \
             patch.object(guard, "get_json", side_effect=response), \
             patch.object(guard, "current_release", return_value=self.root), \
             patch.object(guard, "verify_latest_backup", return_value={"snapshot": "ok"}):
            result = guard.check(args)
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["release_dir"], str(self.root))
            self.assertEqual(result["service"], "owner")
            self.assertEqual(result["provenance_health"]["code"], "manifest_missing")
            self.assertEqual(result["service_health"]["status"], "healthy")
            self.assertEqual(result["backup_health"]["status"], "healthy")
            self.manifest.write_text(json.dumps(self.valid))
            self.assertEqual(guard.check(args)["status"], "healthy")


if __name__ == "__main__":
    unittest.main()
