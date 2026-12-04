#!/usr/bin/python3 -I
"""Socket-activated, local opt-in worker; never an arbitrary root shell."""
import os
import socket
import stat
import subprocess
import sys
import syslog
from pathlib import Path

# Isolated interpreter; only load companion code from this installed release.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import admin_transport as protocol

HELPER = "/usr/local/libexec/synrex-admin"
UID_FILE = "/etc/synrex/admin-client-uid"


def enrolled_uid():
    directory = os.open("/etc/synrex", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        check_owner(os.fstat(directory), stat.S_ISDIR)
        fd = os.open("admin-client-uid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            check_owner(os.fstat(fd), stat.S_ISREG)
            raw = os.read(fd, 32).strip()
        finally:
            os.close(fd)
    finally:
        os.close(directory)
    if not raw.isdigit() or not 0 < int(raw) < 2**32 - 1:
        raise ValueError("invalid enrolled uid")
    return int(raw)


def check_owner(info, file_type):
    if not file_type(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError("unsafe enrollment file")


def reply(code, status=None):
    result = {"protocol": protocol.PROTOCOL, "exitCode": code}
    if status is not None:
        result["status"] = status
    return result


def serve(conn, allowed_uid):
    uid = protocol.peer_uid(conn)
    if uid != allowed_uid:
        syslog.syslog(syslog.LOG_WARNING, "denied peer uid=" + str(uid))
        protocol.send(conn, reply(77))
        return
    try:
        args = protocol.parse_request(protocol.receive(conn, 5))
    except (OSError, ValueError, TimeoutError):
        syslog.syslog(syslog.LOG_WARNING, "denied malformed request uid=" + str(uid))
        protocol.send(conn, reply(77))
        return
    # The existing root-owned helper is the sole action/policy validator.
    # Mutation output goes to the service journal, not an unbounded socket buffer.
    env = {"PATH": "/usr/bin:/bin", "HOME": "/root", "LANG": "C", "SUDO_UID": str(uid)}
    try:
        proc = subprocess.run([HELPER, *args], env=env, cwd="/", stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE if args == ["status"] else None,
                              check=False)
    except OSError:
        protocol.send(conn, reply(70))
        return
    code = proc.returncode if proc.returncode >= 0 else 128 - proc.returncode
    if args == ["status"] and code == 0:
        # Policy lists can be larger than the wire limit; do not truncate a reply
        # into invalid JSON. A local administrator must keep policies bounded.
        import json
        try:
            status = json.loads(proc.stdout)
            protocol.send(conn, reply(code, status))
        except ValueError:
            protocol.send(conn, reply(70))
    else:
        protocol.send(conn, reply(code))


def main():
    if os.geteuid() != 0:
        return 77
    syslog.openlog("synrex-admin-broker", facility=syslog.LOG_AUTHPRIV)
    try:
        with socket.socket(fileno=0) as conn:
            if conn.family != socket.AF_UNIX:
                return 77
            serve(conn, enrolled_uid())
    except (OSError, ValueError):
        # In particular, a disconnect after dispatch is not a safe retry.
        syslog.syslog(syslog.LOG_WARNING, "request failed or peer disconnected; inspect helper audit")
        return 70
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
