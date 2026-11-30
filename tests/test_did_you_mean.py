"""navigator.did_you_mean(): a corrected query for a typo, else None."""
import pytest

import core
from core.navigator import _max_typos, did_you_mean


@pytest.mark.parametrize("typo, fixed", [
    ("gardes", "grades"),          # two letters swapped: 2 edits of 6
    ("grdaes", "grades"),
    ("libary", "library"),
    ("scholarshp", "scholarship"),
    ("tuiton bill", "tuition bill"),
    ("registraton", "registration"),
])
def test_typo_gives_the_correct_word(typo, fixed):
    assert did_you_mean(typo) == fixed


def test_only_the_wrong_word_changes_and_punctuation_goes():
    assert did_you_mean("my gardes") == "my grades"
    assert did_you_mean("Where are my GARDES?") == "where are my grades"


@pytest.mark.parametrize("typo, fixed", [
    ("성젹", "성적"),               # one wrong vowel = one jamo edit
    ("장햑금", "장학금"),
    ("성젹 조회", "성적 조회"),
])
def test_korean_typo(typo, fixed):
    assert did_you_mean(typo) == fixed


@pytest.mark.parametrize("nonsense", ["xqzvbnmw", "asdfghjkl", "qwpoeiru", "ㅋㅋㅋㅋㅋㅋ"])
def test_nonsense_gives_none(nonsense):
    assert did_you_mean(nonsense) is None


@pytest.mark.parametrize("exact", ["grades", "Grades", "성적", "성적 조회", "library", "my grades", "장학금"])
def test_an_exact_match_does_not_trigger_it(exact):
    assert did_you_mean(exact) is None


@pytest.mark.parametrize("question", [
    "when does course registration start", "show me exam schedule", "where is the library",
    "qishki tatil qachon", "baholarim qayerda?", "수강신청 언제", "reset password",
])
def test_normal_questions_are_left_alone(question):
    # question words ("when", "qachon", "qishki") are known; short words are never changed
    assert did_you_mean(question) is None


def test_threshold_grows_with_the_word():
    assert [_max_typos(n) for n in (4, 5, 6, 9, 10, 20)] == [1, 1, 2, 2, 3, 3]


def test_empty_query_is_an_error():
    for query in ("", "  ", "?!"):
        with pytest.raises(ValueError):
            did_you_mean(query)


def test_is_deterministic_and_exported():
    assert core.did_you_mean("gardes") == did_you_mean("gardes") == "grades"


@pytest.mark.parametrize("synonym", ["webmail", "dining hall", "marks", "kontrakt"])
def test_synonym_words_are_known_words(synonym):
    # data/synonyms.json words find pages through the synonym graph: never "correct" them
    assert did_you_mean(synonym) is None
