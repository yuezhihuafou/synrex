import importlib.machinery
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

loader = importlib.machinery.SourceFileLoader("component_release", str(Path(__file__).with_name("component-release.py")))
spec = importlib.util.spec_from_loader(loader.name, loader)
release = importlib.util.module_from_spec(spec)
loader.exec_module(release)


class ManifestTests(unittest.TestCase):
    def test_exact_assets_and_revision(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            files = {name: name.encode() for name in release.FILES}
            for name, content in files.items():
                (path / name).write_bytes(content)
            revision = "a" * 40
            data = release.manifest(revision, files)
            (path / release.MANIFEST).write_text(json.dumps(data))
            self.assertEqual(release.verify(path, revision), data)
            with self.assertRaises(ValueError):
                release.verify(path, "b" * 40)
            (path / "admin_client.py").write_text("changed")
            with self.assertRaises(ValueError):
                release.verify(path, revision)
            (path / "admin_client.py").write_bytes(files["admin_client.py"])
            (path / "extra").touch()
            with self.assertRaises(ValueError):
                release.verify(path, revision)
            (path / "extra").unlink()
            (path / "admin_client.py").unlink()
            (path / "admin_client.py").symlink_to("admin_broker.py")
            with self.assertRaises(ValueError):
                release.verify(path, revision)


if __name__ == "__main__":
    unittest.main()
