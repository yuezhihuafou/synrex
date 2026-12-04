#!/usr/bin/python3 -I
"""Unprivileged client; works without sudo or process privilege escalation."""
import json
import socket
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import admin_transport as protocol


def main(args):
    request = {"protocol": protocol.PROTOCOL, "args": args}
    try:
        protocol.parse_request(request)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 77
    dispatched = False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(5)
            conn.connect(protocol.SOCKET_PATH)
            if protocol.peer_uid(conn) != 0:
                raise ValueError("unexpected non-root socket peer")
            dispatched = True
            protocol.send(conn, request)
            result = protocol.receive(conn, 300)
            if (not isinstance(result, dict) or result.get("protocol") != protocol.PROTOCOL
                    or type(result.get("exitCode")) is not int or not 0 <= result["exitCode"] <= 255):
                raise ValueError("invalid response")
            print(json.dumps(result, sort_keys=True))
            return result["exitCode"]
    except (OSError, ValueError) as exc:
        state = "outcome unknown; inspect audit, do not automatically retry" if dispatched else "not dispatched"
        print("synrex-admin: " + state + ": " + str(exc), file=sys.stderr)
        return 70 if dispatched else 77


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
