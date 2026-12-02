"""The absolute relevance gate: search() returns [] when nothing on a Sejong site is about the
query (core/navigator.py _is_relevant, MIN_RELEVANCE, MIN_LEXICAL; eval/relevance.py).

Fast tests use FakeEmbedder (conftest.py), which has no calibrated threshold, so they give it
one (FAKE_THRESHOLD, between its unrelated and real cosines for these queries). The real-model
tests at the bottom are marked slow:  .venv/bin/python -m pytest -m slow tests/test_relevance.py
"""
import json
from urllib.parse import quote

import pytest

import core
from core import navigator
from eval.relevance import KNOWN_LEAKS, MISSED_BEFORE_GATE, REAL_QUERIES, UNRELATED_QUERIES

FAKE_THRESHOLD = 0.45  # FakeEmbedder: "London tower" 0.29, "pizza near me" 0.37; "my grades" 0.57
UNRELATED = ["London tower", "pizza near me", "asdfgh", "football score"]


@pytest.fixture
def gated(monkeypatch):
    monkeypatch.setitem(navigator.MIN_RELEVANCE, "fake-trigram", FAKE_THRESHOLD)


# ---------------------------------------------------------------- the gate itself


def test_is_relevant_needs_one_of_the_three_signals(gated):
    lexical_none, lexical_weak, lexical_ok = {"a": 0.0}, {"a": navigator.MIN_LEXICAL - 0.01}, {"a": navigator.MIN_LEXICAL}
    low, high = {"a": FAKE_THRESHOLD - 0.01}, {"a": FAKE_THRESHOLD}
    assert not navigator._is_relevant(low, lexical_none, None)
    assert not navigator._is_relevant(low, lexical_weak, None)   # a weak fuzzy hit is not a match
    assert navigator._is_relevant(low, lexical_ok, None)
    assert navigator._is_relevant(high, lexical_none, None)
    assert navigator._is_relevant(low, lexical_none, {"rows": [], "buttons": []})  # the calendar card
    assert not navigator._is_relevant({}, lexical_none, None)    # w = 0: no cosine to go on


def test_thresholds_are_documented_constants():
    assert navigator.MIN_LEXICAL == 0.35
    assert navigator.MIN_RELEVANCE == {"multilingual-e5-small": 0.8212}
    source = open(navigator.__file__, encoding="utf-8").read()
    for number in ("0.8169", "0.8255", "0.8276", "0.32", "0.67"):  # both groups, next to the constant
        assert number in source


def test_an_uncalibrated_model_is_not_gated_by_cosine():
    assert navigator.min_relevance() is None  # FakeEmbedder has no entry
    assert core.search("London tower", 3)      # the old behaviour: some page


# ---------------------------------------------------------------- search() with the gate


@pytest.mark.parametrize("query", UNRELATED)
def test_unrelated_queries_return_nothing(gated, query):
    assert core.search(query, 5) == []


@pytest.mark.parametrize("query, expected", [
    ("my grades", "sjpt.current_semester_grades"),
    ("성적", "sjpt.current_semester_grades"),
    ("study room", "library.studyroom_booking"),
    ("tuition bill", "sjpt.registration_history_tuition_bill_print"),
    ("baholarim", "sjpt.current_semester_grades"),
])
def test_real_queries_keep_their_page_in_the_top_3(gated, query, expected):
    assert expected in [r["id"] for r in core.search(query, 3)]


def test_a_calendar_question_passes_the_gate(gated):
    assert core.search("when does spring semester start", 3)  # lexical 0.32 alone would not


def test_a_typo_still_gets_did_you_mean_when_the_results_are_empty(gated):
    assert core.search("London gardes", 5) == []
    assert core.did_you_mean("London gardes") == "london grades"
    assert core.did_you_mean("gardes") == "grades" and core.search("gardes", 3)


def test_lexical_only_search_needs_real_lexical_evidence():
    assert navigator.search_with_weight("London tower", 5, 0.0) == []
    assert navigator.search_with_weight("my grades", 3, 0.0)


# ---------------------------------------------------------------- both servers


def test_both_servers_return_the_same_empty_list(gated):
    from server import HTTPServer
    from tests.test_server_parity import ask_fastapi, ask_tcp

    server = HTTPServer("127.0.0.1", 0, log=False)
    server.start_in_thread()
    try:
        for question in ["London tower", "pizza near me", "London gardes"]:
            target = f"/search?q={quote(question)}&k=5"
            status, headers, body = ask_fastapi("GET", target)
            assert (status, headers, body) == ask_tcp(server, "GET", target)
            assert status == 200 and json.loads(body) == []
            target = f"/did_you_mean?q={quote(question)}"
            assert ask_fastapi("GET", target) == ask_tcp(server, "GET", target)
    finally:
        server.shutdown()


# ---------------------------------------------------------------- the real model (slow)


@pytest.mark.slow
def test_real_model_threshold_applies():
    assert navigator.min_relevance() == 0.8212


@pytest.mark.slow
@pytest.mark.parametrize("query", [q for q in UNRELATED_QUERIES if q not in KNOWN_LEAKS])
def test_real_model_unrelated_queries_return_nothing(query):
    assert core.search(query, 5) == []


@pytest.mark.slow
@pytest.mark.parametrize("query, expected", REAL_QUERIES)
def test_real_model_real_queries_still_find_their_page(query, expected):
    ids = [r["id"] for r in core.search(query, 3)]
    assert ids, "the gate dropped a real query"
    if query not in MISSED_BEFORE_GATE:
        assert expected in ids


@pytest.mark.slow
@pytest.mark.parametrize("typo, fixed", [("gardes", "grades"), ("grdaes", "grades"), ("London gardes", "london grades")])
def test_real_model_typos_get_did_you_mean(typo, fixed):
    assert core.did_you_mean(typo) == fixed


@pytest.mark.slow
def test_real_model_both_servers_agree_on_an_empty_result():
    from server import HTTPServer
    from tests.test_server_parity import ask_fastapi, ask_tcp

    server = HTTPServer("127.0.0.1", 0, log=False)
    server.start_in_thread()
    try:
        for question in ["London tower", "pizza near me", "where are my grades"]:
            target = f"/search?q={quote(question)}&k=3"
            assert ask_tcp(server, "GET", target) == ask_fastapi("GET", target)
    finally:
        server.shutdown()
