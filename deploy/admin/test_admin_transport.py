import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import admin_transport as wire
import admin_broker as broker


class TransportTests(unittest.TestCase):
    def call(self, request, allowed_uid=None):
        left, right = socket.socketpair()
        errors = []
        def worker():
            try:
                with right:
                    broker.serve(right, os.getuid() if allowed_uid is None else allowed_uid)
            except Exception as exc:
                errors.append(exc)
        thread = threading.Thread(target=worker)
        thread.start()
        with left:
            wire.send(left, request)
            result = wire.receive(left, 3)
        thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        return result

    def test_status(self):
        with patch.object(broker.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b'{"version":1}')) as run:
            self.assertEqual(self.call({"protocol": 1, "args": ["status"]}),
                             {"protocol": 1, "exitCode": 0, "status": {"version": 1}})
            self.assertEqual(run.call_args.args[0], [broker.HELPER, "status"])
            self.assertEqual(run.call_args.kwargs["env"]["SUDO_UID"], str(os.getuid()))

    def test_wrong_peer(self):
        with patch.object(broker.subprocess, "run") as run:
            # The kernel may reset a socket closed with unread request bytes.
            # Either a denial receipt or immediate disconnect is fail-closed.
            try:
                self.assertEqual(self.call({"protocol": 1, "args": ["status"]}, os.getuid() + 1)["exitCode"], 77)
            except (ConnectionResetError, BrokenPipeError):
                pass
            run.assert_not_called()

    def test_malformed_and_arbitrary_actions(self):
        with patch.object(broker.subprocess, "run") as run:
            for request in ({"protocol": 2, "args": ["status"]},
                            {"protocol": True, "args": ["status"]},
                            {"protocol": 1, "args": ["shell", "id"]},
                            {"protocol": 1, "args": ["status", "x"]},
                            {"protocol": 1, "args": ["package-install", "x\n"]},
                            {"protocol": 1, "args": ["status"], "env": {}},
                            {"protocol": 1, "args": ["package-install", "a" * 129]}):
                with self.subTest(request=request):
                    self.assertEqual(self.call(request)["exitCode"], 77)
            run.assert_not_called()

    def test_helper_denial_propagates(self):
        with patch.object(broker.subprocess, "run", return_value=subprocess.CompletedProcess([], 77)) as run:
            self.assertEqual(self.call({"protocol": 1, "args": ["service-restart", "ssh.service"]})["exitCode"], 77)
            self.assertEqual(run.call_args.args[0], [broker.HELPER, "service-restart", "ssh.service"])

    def test_message_limit(self):
        left, right = socket.socketpair()
        with left, right:
            left.sendall(b"x" * (wire.MAX_MESSAGE + 1))
            left.shutdown(socket.SHUT_WR)
            with self.assertRaises(ValueError):
                wire.receive(right, 1)


if __name__ == "__main__":
    unittest.main()
