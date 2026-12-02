"""Where to put search's absolute relevance gate (core/navigator.py MIN_RELEVANCE, MIN_LEXICAL).

search() min-max scales the embedding cosine per query, so on its own the best page always
looks like a match, even for "pizza near me". The gate looks at the RAW cosine of the best
item instead. This script prints that number for real Sejong questions and for unrelated
ones, with the other two signals the gate checks (best lexical/synonym score, calendar card).
Then, for the queries the lexical floor and the calendar card do NOT decide, it prints the
two cosine groups and the midpoint between them: the place for MIN_RELEVANCE.

    .venv/bin/python -m eval.relevance                                  # the default model
    .venv/bin/python -m eval.relevance models/e5-small-sejong           # the fine-tuned one
    .venv/bin/python -m eval.relevance intfloat/multilingual-e5-small models/e5-small-sejong

Uses the real model and the default vector cache (the first run downloads the model).
"""
from __future__ import annotations

import sys

# (query, expected menu item id): English, Korean and Uzbek, short and long, with typos.
# The ids are the ones eval/questions.py already agreed on.
REAL_QUERIES = [
    ("where are my grades", "sjpt.current_semester_grades"),
    ("my grades", "sjpt.current_semester_grades"),
    ("gardes", "sjpt.current_semester_grades"),
    ("grdaes", "sjpt.current_semester_grades"),
    ("GPA", "sjpt.current_semester_grades"),
    ("show my exam results", "sjpt.current_semester_grades"),
    ("study room", "library.studyroom_booking"),
    ("reserve a quiet place to study", "library.studyroom_booking"),
    ("tuition bill", "sjpt.registration_history_tuition_bill_print"),
    ("print my tuition invoice", "sjpt.registration_history_tuition_bill_print"),
    ("how do I renew a libary book", "library.my_loans"),
    ("submit homework", "ecampus.my_courses"),
    ("my weekly class schedule", "sjpt.registered_courses_inquiry_print"),
    ("change my phone number and address", "sjpt.personal_information_management"),
    ("cinema room", "library.cinemaroom_booking"),
    ("성적", "sjpt.current_semester_grades"),
    ("성적 조회", "sjpt.current_semester_grades"),
    ("이번 학기 학점 확인", "sjpt.current_semester_grades"),
    ("빌린 책 반납 기한", "library.my_loans"),
    ("등록금 고지서 츨력", "sjpt.registration_history_tuition_bill_print"),
    ("도서관 스터디룸 예약", "library.studyroom_booking"),
    ("교수님 평가하기", "sjpt.course_evaluation"),
    ("장학금 받으려면", "sjpt.scholarship_registration_student_support"),
    ("baholarim qayerda", "sjpt.current_semester_grades"),
    ("baholarim", "sjpt.current_semester_grades"),
    ("imtihon natijalarim", "sjpt.current_semester_grades"),
    ("kontrakt to'lovi kvitansiyasini chiqarish", "sjpt.registration_history_tuition_bill_print"),
    ("kutubxonadan olgan kitoblarim", "library.my_loans"),
    ("xona band qilish", "library.studyroom_booking"),
    ("dars jadavli", "sjpt.registered_courses_inquiry_print"),
]

# Nothing on a Sejong site answers these.
UNRELATED_QUERIES = [
    "London tower", "pizza near me", "weather tomorrow", "football score", "asdfgh",
    "how to cook rice", "cheap flights to Paris", "bitcoin price", "netflix movies",
    "best pizza recipe", "who won the world cup", "lyrics of yesterday", "car insurance quote",
    "funny cat videos", "iphone 17 review", "qwerty zxcv", "dog food brands",
    "how tall is mount everest", "stock market today", "translate hello to french",
    "런던 타워", "피자 배달", "내일 날씨", "축구 경기 결과", "라면 끓이는 법",
    "ob-havo ertaga", "futbol natijalari", "palov retsepti", "arzon aviachiptalar", "mashina sotib olish",
]

# Unrelated queries the gate lets through with the default model (see core/navigator.py):
# "how to cook rice" by cosine (0.8276, above the lowest real query that needs the cosine) and
# "futbol natijalari" by a real fuzzy word match ("natijalari" ~ "baholash natijalari", 0.63).
KNOWN_LEAKS = {"how to cook rice", "futbol natijalari"}

# Real queries whose expected page was NOT in the top 3 before the gate existed (2026-12-02,
# both models): a ranking issue, not the gate's. Tests only check that they still get results.
MISSED_BEFORE_GATE = {"show my exam results", "submit homework", "my weekly class schedule",
                      "빌린 책 반납 기한", "imtihon natijalarim", "dars jadavli"}


def best_raw_cosine(query: str) -> float:
    """The highest embedding cosine over all items, before the per-query scaling."""
    from core import navigator
    raw = navigator._vector_index().scores(query.strip())
    return max(raw.values()) if raw else 0.0


def signals(query: str) -> tuple[float, float, bool]:
    """(best raw cosine, best lexical-or-synonym score, calendar card?) for one query."""
    from core import calendar, navigator
    from index.text import normalize
    lexical = navigator._lexical_and_synonym_scores(normalize(query))
    return best_raw_cosine(query), max(lexical.values(), default=0.0), calendar.answer(query) is not None


def report(model_name: str) -> tuple[float, float]:
    """Print both groups for one model. → (lowest real cosine, highest unrelated cosine)."""
    from core import navigator
    from ml.embedder import Embedder

    navigator.use_embedder(Embedder(model_name), cache_dir=navigator.DEFAULT_CACHE_DIR)
    print(f"\n=== {model_name} ===")
    groups = {"real": [q for q, _ in REAL_QUERIES], "unrelated": UNRELATED_QUERIES}
    cosines = {}
    for name, queries in groups.items():
        print(f"\n{name} queries         best raw cosine   lexical   calendar")
        rows = sorted(((*signals(q), q) for q in queries), reverse=True)
        for cosine, lexical, card, query in rows:
            print(f"  {query[:36]:<38} {cosine:.4f}        {lexical:.2f}      {'yes' if card else '-'}")
        cosines[name] = [row[0] for row in rows]
    low_real, high_unrelated = min(cosines["real"]), max(cosines["unrelated"])
    print(f"\ncosine alone: lowest real {low_real:.4f}   highest unrelated {high_unrelated:.4f}   "
          f"gap {low_real - high_unrelated:+.4f}")

    # What the cosine has to decide: queries with no calendar card and lexical < MIN_LEXICAL.
    def cosine_only(queries):
        return sorted((cos, q) for cos, lex, card, q in ((*signals(q), q) for q in queries)
                      if not card and lex < navigator.MIN_LEXICAL)
    real = cosine_only(groups["real"])
    unrelated = [row for row in cosine_only(groups["unrelated"]) if row[1] not in KNOWN_LEAKS]
    print(f"left to the cosine (lexical < {navigator.MIN_LEXICAL}, no calendar card; known leaks aside):")
    if real and unrelated:
        (lo, lo_q), (hi, hi_q) = real[0], unrelated[-1]
        print(f"  lowest real {lo:.4f} ({lo_q})   highest unrelated {hi:.4f} ({hi_q})   "
              f"midpoint {(lo + hi) / 2:.4f}" + ("" if lo > hi else "   (they overlap: no threshold)"))
    return low_real, high_unrelated


def main(argv: list[str]) -> None:
    from ml.embedder import DEFAULT_MODEL
    for model_name in argv or [DEFAULT_MODEL]:
        report(model_name)


if __name__ == "__main__":
    main(sys.argv[1:])
