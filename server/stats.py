# AI-generated — to be rewritten by me
"""UDP stats: one small datagram per answered request, fire-and-forget.

    TCP server ──sendto()──> UDP listener (prints running counts)

A datagram is JSON, e.g. {"method": "GET", "path": "/search", "status": 200, "ms": 12.3}.
Only the endpoint path is sent, never the query string: what people search for stays on
the TCP side. An unknown path is sent as "other".

UDP has no connection and no retry: a lost datagram is a lost count, and the TCP server
never waits for the listener (it may not even be running).

    .venv/bin/python -m server.stats --port 8125            # the listener
    .venv/bin/python -m server --stats 127.0.0.1:8125       # the TCP server, sending to it
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
from collections import Counter

from server.app import ENDPOINTS

MAX_DATAGRAM = 512  # our datagrams are ~80 bytes; anything bigger is not ours


def parse_address(text: str) -> tuple[str, int]:
    """"127.0.0.1:8125" -> ("127.0.0.1", 8125)."""
    host, sep, port = text.rpartition(":")
    if not sep or not host or not port.isdigit():
        raise ValueError(f"expected HOST:PORT, got {text!r}")
    return host, int(port)


class StatsSender:
    """Sends one datagram per request. Never raises and never blocks the TCP server."""

    def __init__(self, host: str, port: int) -> None:
        self.address = (host, port)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)

    def send(self, method: str, path: str, status: int, ms: float) -> None:
        stat = {"method": method, "path": path if path in ENDPOINTS else "other",
                "status": status, "ms": round(ms, 1)}
        try:
            self.sock.sendto(json.dumps(stat).encode("utf-8"), self.address)
        except OSError:
            pass  # no listener, full buffer, network down: stats are optional

    def close(self) -> None:
        self.sock.close()


class StatsListener:
    """Receives datagrams and keeps counts per (path, status). ``port=0`` picks a free port."""

    def __init__(self, host: str = "127.0.0.1", port: int = 8125) -> None:
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind((host, port))
        self.host, self.port = self.sock.getsockname()[:2]
        self.counts: Counter[tuple[str, int]] = Counter()
        self.total_ms = 0.0
        self.ignored = 0

    def receive(self, timeout: float | None = None) -> dict | None:
        """Wait for one datagram; return it as a dict (None for a bad datagram)."""
        self.sock.settimeout(timeout)
        data, _ = self.sock.recvfrom(MAX_DATAGRAM)
        try:
            stat = json.loads(data.decode("utf-8"))
            key = (str(stat["path"]), int(stat["status"]))
            ms = float(stat["ms"])
        except (ValueError, KeyError, TypeError, UnicodeDecodeError):
            self.ignored += 1
            return None
        self.counts[key] += 1
        self.total_ms += ms
        return stat

    def summary(self) -> str:
        total = sum(self.counts.values())
        avg = self.total_ms / total if total else 0.0
        parts = ", ".join(f"{path} {status}: {n}" for (path, status), n in sorted(self.counts.items()))
        return f"{total} requests, avg {avg:.1f}ms ({parts})"

    def close(self) -> None:
        self.sock.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Sejong Navigator UDP stats listener")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8125)
    args = parser.parse_args()
    listener = StatsListener(args.host, args.port)
    print(f"listening for stats on udp://{listener.host}:{listener.port}  (Ctrl+C to stop)", file=sys.stderr)
    try:
        while True:
            stat = listener.receive()
            if stat is not None:
                print(f"{stat['method']} {stat['path']} {stat['status']} {stat['ms']}ms | {listener.summary()}")
    except KeyboardInterrupt:
        pass
    finally:
        listener.close()


if __name__ == "__main__":
    main()
