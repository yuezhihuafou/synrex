import importlib.machinery
import importlib.util
import json
from pathlib import Path
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import patch

loader = importlib.machinery.SourceFileLoader("synrex_admin", str(Path(__file__).with_name("synrex-admin")))
spec = importlib.util.spec_from_loader(loader.name, loader)
admin = importlib.util.module_from_spec(spec)
loader.exec_module(admin)


class AdminTests(unittest.TestCase):
    def setUp(self):
        self.policy = admin.parse_policy(json.dumps({
            "version": 1, "packages": ["ripgrep"], "services": ["example.service"]
        }))

    def test_fixed_argv(self):
        self.assertEqual(admin.command_for(["package-install", "ripgrep"], self.policy),
                         ["/usr/bin/apt-get", "-y", "--no-remove", "--no-install-recommends", "install", "--", "ripgrep"])
        self.assertEqual(admin.command_for(["service-restart", "example.service"], self.policy),
                         ["/usr/bin/systemctl", "--system", "--no-ask-password", "restart", "--", "example.service"])

    def test_arbitrary_commands_and_options_denied(self):
        for args in (["shell", "id"], ["package-install", "unapproved"], ["service-restart", "ssh.service"],
                     ["package-install", "--config-file=/tmp/x"], ["package-install", "./x.deb"],
                     ["package-install", "ripgrep", "-o", "x"], ["service-restart", "example.service;id"],
                     ["package-install", "ripgrep=1"], ["package-install", "ripgrep-"],
                     ["package-install", "ripgrep+"], ["package-install", "rip.grep"],
                     ["service-restart", "example@foo.service"]):
            with self.subTest(args=args), self.assertRaises(admin.Denied):
                admin.command_for(args, self.policy)

    def test_closed_by_default(self):
        policy = admin.parse_policy(Path(__file__).with_name("admin-policy.example.json").read_text())
        with self.assertRaises(admin.Denied):
            admin.command_for(["package-install", "ripgrep"], policy)

    def test_malformed_policies(self):
        for data in ({}, {"version": True, "packages": [], "services": []},
                     {"version": 1, "packages": ["--foo"], "services": []},
                     {"version": 1, "packages": [], "services": ["x/evil.service"]},
                     {"version": 1, "packages": [], "services": [], "cmd": "id"}):
            with self.subTest(data=data), self.assertRaises(admin.Denied):
                admin.parse_policy(json.dumps(data))

    def test_policy_permissions(self):
        admin.check_root_owned(SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0))
        for uid, mode in ((1000, 0o644), (0, 0o664), (0, 0o646)):
            with self.assertRaises(admin.Denied):
                admin.check_root_owned(SimpleNamespace(st_mode=stat.S_IFREG | mode, st_uid=uid))
        with self.assertRaises(admin.Denied):
            admin.check_root_owned(SimpleNamespace(st_mode=stat.S_IFLNK | 0o777, st_uid=0))

    def test_unprivileged_does_not_execute(self):
        with patch.object(admin.os, "geteuid", return_value=1000), patch.object(admin.subprocess, "run") as run:
            self.assertEqual(admin.main(["package-install", "ripgrep"]), 77)
            run.assert_not_called()

    def test_execution_contract_and_audit(self):
        with patch.object(admin.os, "geteuid", return_value=0), patch.object(admin, "load_policy", return_value=self.policy), patch.object(admin, "audit") as audit, patch.object(admin.subprocess, "run", return_value=SimpleNamespace(returncode=3)) as run:
            self.assertEqual(admin.main(["package-install", "ripgrep"]), 3)
            run.assert_called_once_with(admin.command_for(["package-install", "ripgrep"], self.policy),
                                        env=admin.ENV, cwd="/", stdin=admin.subprocess.DEVNULL, check=False)
            self.assertEqual([call.args[0] for call in audit.call_args_list], ["started", "finished"])


if __name__ == "__main__":
    unittest.main()
