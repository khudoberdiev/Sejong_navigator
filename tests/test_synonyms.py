"""index/synonyms.py (graph + BFS) and synonyms in search (core/navigator.py)."""
import json

import pytest

from core import navigator
from index.synonyms import DEFAULT_PATH, SynonymGraph, load_groups
from index.text import normalize

GRAPH = SynonymGraph([
    ["grades", "marks", "성적"],
    ["gpa", "grade point average", "grades"],   # shares "grades" with the first group
    ["library", "도서관"],
])


def test_direct_synonym_is_one_step():
    assert ("marks", 1) in GRAPH.expand_with_steps("grades")
    assert normalize("성적") in GRAPH.expand("marks")


def test_two_step_synonym_through_a_shared_word():
    steps = dict(GRAPH.expand_with_steps("GPA"))
    assert steps["gpa"] == 0 and steps["grades"] == 1
    assert steps["marks"] == 2 and steps[normalize("성적")] == 2  # gpa -> grades -> marks


def test_expand_starts_with_the_term_and_goes_by_distance():
    found = GRAPH.expand_with_steps("gpa")
    assert found[0] == ("gpa", 0)
    distances = [d for _, d in found]
    assert distances == sorted(distances)


def test_separate_groups_stay_separate():
    assert "library" not in GRAPH.expand("grades")
    assert GRAPH.expand("도서관") == [normalize("도서관"), "library"]


def test_unknown_word_returns_only_itself():
    assert GRAPH.expand("Cafeteria") == ["cafeteria"]
    assert GRAPH.expand("?!") == []


def test_no_infinite_loop_on_cycles():
    # a - b - c - a in three groups, plus a longer ring: BFS must stop and list each word once
    ring = SynonymGraph([["a1", "b1"], ["b1", "c1"], ["c1", "a1"], *[[f"w{i}", f"w{(i + 1) % 50}"] for i in range(50)]])
    assert sorted(ring.expand("a1")) == ["a1", "b1", "c1"]
    words = ring.expand("w0")
    assert len(words) == len(set(words)) == 50
    assert dict(ring.expand_with_steps("w0"))["w25"] == 25  # the far side of the ring


def test_case_and_punctuation_do_not_matter():
    graph = SynonymGraph([["Add/Drop", "course change"]])
    assert graph.expand("add drop") == ["add drop", "course change"]


def test_terms_in_finds_whole_words_only():
    assert GRAPH.terms_in("what is my gpa") == ["gpa"]
    assert GRAPH.terms_in("gradesheet") == []


def test_the_data_file_has_enough_groups_in_english_and_korean():
    groups = load_groups()
    assert len(groups) >= 20
    hangul = [g for g in groups if any("가" <= ch <= "힣" for w in g for ch in w)]
    assert len(hangul) >= 20
    graph = SynonymGraph(groups)
    assert {"grades", "marks", "gpa"} <= set(graph.expand("GPA"))
    assert normalize("성적") in graph.expand("gpa")


def test_bad_data_file_is_refused(tmp_path):
    path = tmp_path / "synonyms.json"
    path.write_text(json.dumps({"groups": [["only one"]]}), encoding="utf-8")
    with pytest.raises(ValueError):
        load_groups(path)
    assert DEFAULT_PATH.name == "synonyms.json"


# ---------------------------------------------------------------- in search


@pytest.mark.parametrize("query", ["GPA", "marks", "my marks", "성적", "grades", "평점"])
def test_synonyms_find_the_grades_page_in_the_top_3(query):
    ids = [r["id"] for r in navigator.search(query, 3)]
    assert "sjpt.current_semester_grades" in ids


def test_marks_needs_the_synonyms(monkeypatch):
    # lexical only: "marks" is in no menu name or keyword, so only the synonyms find a grades page
    grades_pages = {"sjpt.current_semester_grades", "sjpt.completed_grades_inquiry"}
    with_synonyms = {r["id"] for r in navigator.search_with_weight("marks", 3, 0.0)}
    assert grades_pages & with_synonyms
    monkeypatch.setattr(navigator, "_synonym_scores", lambda q: {})
    without = {r["id"] for r in navigator.search_with_weight("marks", 3, 0.0)}
    assert not grades_pages & without


def test_a_synonym_scores_below_the_word_itself():
    q = normalize("school fees")
    synonym = navigator._synonym_scores(q)
    exact = navigator._lexical_scores(normalize("tuition"))
    page = "sjpt.registration_history_tuition_bill_print"
    assert 0 < synonym[page] < 1.0
    assert synonym[page] <= navigator.SYNONYM_FACTOR * max(exact[page], 1.0)


def test_two_steps_score_lower_than_one():
    q = normalize("gpa")
    direct = navigator.SYNONYM_FACTOR       # gpa -> grades
    twice = navigator.SYNONYM_FACTOR ** 2   # gpa -> grades -> marks
    assert direct > twice
    assert max(navigator._synonym_scores(q).values()) <= direct
