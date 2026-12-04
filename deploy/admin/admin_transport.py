"""Small local-only protocol for the opt-in Linux administrator service."""
import json
import os
import socket
import struct
import time

PROTOCOL = 1
MAX_MESSAGE = 4096
SOCKET_PATH = "/run/synrex-admin/request.sock"


def peer_uid(conn):
    return struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]


def receive(conn, timeout):
    deadline = time.monotonic() + timeout
    data = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("message deadline")
        conn.settimeout(remaining)
        part = conn.recv(min(1024, MAX_MESSAGE + 1 - len(data)))
        if not part:
            break
        data.extend(part)
        if len(data) > MAX_MESSAGE:
            raise ValueError("message too large")
    return json.loads(data)


def send(conn, obj):
    data = json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(data) > MAX_MESSAGE:
        raise ValueError("message too large")
    conn.settimeout(5)
    conn.sendall(data)
    conn.shutdown(socket.SHUT_WR)


def parse_request(obj):
    if (not isinstance(obj, dict) or set(obj) != {"protocol", "args"}
            or type(obj["protocol"]) is not int or obj["protocol"] != PROTOCOL):
        raise ValueError("invalid protocol")
    args = obj["args"]
    if not isinstance(args, list) or not 1 <= len(args) <= 2:
        raise ValueError("invalid arguments")
    if any(not isinstance(arg, str) or not 1 <= len(arg) <= 128
           or not arg.isascii() or any(not (32 <= ord(c) < 127) for c in arg) for arg in args):
        raise ValueError("invalid argument text")
    if args != ["status"] and not (len(args) == 2 and args[0] in ("package-install", "service-restart")):
        raise ValueError("unsupported action")
    return args
