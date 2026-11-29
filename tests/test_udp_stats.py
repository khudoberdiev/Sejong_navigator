# AI-generated — to be rewritten by me
"""UDP stats (server/stats.py): the TCP server sends one datagram per answered request,
with the endpoint path only (never the query string), and never fails when nobody listens.
Also: server/ is the only server folder, and every file in it keeps the AI-generated header.
"""
import http.client
import json
import socket
import subprocess
import sys
from pathlib import Path

import pytest

from server import HTTPServer
from server.stats import StatsListener, StatsSender, parse_address

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def listener():
    stats = StatsListener("127.0.0.1", 0)
    yield stats
    stats.close()


def _serve(stats):
    server = HTTPServer("127.0.0.1", 0, log=False, stats=stats)
    server.start_in_thread()
    return server


def test_one_datagram_per_request_without_the_query(listener):
    sender = StatsSender(listener.host, listener.port)
    server = _serve(sender)
    try:
        conn = http.client.HTTPConnection(server.host, server.port, timeout=10)  # one keep-alive connection
        for target in ("/health", "/suggest?q=%EC%84%B1%EC%A0%81", "/route?to=sjpt.no_such_page", "/secret-path"):
            conn.request("GET", target)
            conn.getresponse().read()
        conn.close()
        got = [listener.receive(timeout=5) for _ in range(4)]
    finally:
        server.shutdown()
        sender.close()
    assert [(s["method"], s["path"], s["status"]) for s in got] == [
        ("GET", "/health", 200), ("GET", "/suggest", 200), ("GET", "/route", 400), ("GET", "other", 404)]
    for stat in got:
        assert set(stat) == {"method", "path", "status", "ms"} and stat["ms"] >= 0
        assert "?" not in stat["path"] and "secret" not in json.dumps(stat)
    assert listener.summary().startswith("4 requests, avg ")


def test_sending_never_fails_without_a_listener():
    free = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    free.bind(("127.0.0.1", 0))
    port = free.getsockname()[1]
    free.close()  # nobody listens on this port now
    sender = StatsSender("127.0.0.1", port)
    server = _serve(sender)
    try:
        for _ in range(3):
            conn = http.client.HTTPConnection(server.host, server.port, timeout=10)
            conn.request("GET", "/health")
            assert conn.getresponse().status == 200
            conn.close()
    finally:
        server.shutdown()
        sender.close()


def test_listener_ignores_bad_datagrams(listener):
    raw = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for junk in (b"not json", b'{"path": "/health"}', "성".encode("utf-16")):
        raw.sendto(junk, (listener.host, listener.port))
        assert listener.receive(timeout=5) is None
    raw.close()
    assert listener.ignored == 3 and listener.summary() == "0 requests, avg 0.0ms ()"


def test_parse_address():
    assert parse_address("127.0.0.1:8125") == ("127.0.0.1", 8125)
    for bad in ("8125", "127.0.0.1:", ":8125", "host:port"):
        with pytest.raises(ValueError):
            parse_address(bad)


def test_command_line_rejects_a_bad_stats_address():
    proc = subprocess.run([sys.executable, "-m", "server", "--no-warmup", "--stats", "nope"],
                          cwd=ROOT, capture_output=True, text=True, timeout=60)
    assert proc.returncode == 2 and "expected HOST:PORT" in proc.stderr


def test_server_folder_renamed_and_headers_kept():
    assert not (ROOT / "server_ai").exists()
    files = sorted((ROOT / "server").glob("*.py"))
    assert {f.name for f in files} == {"__init__.py", "__main__.py", "app.py", "protocol.py", "server.py", "stats.py"}
    for f in files:
        assert f.read_text(encoding="utf-8").startswith("# AI-generated — to be rewritten by me\n"), f.name
