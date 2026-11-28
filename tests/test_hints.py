# AI-generated — to be rewritten by me
"""Problem K: in-page hints for tricky pages (data/hints.json).

Lookup, the Done-state text and the extra step's item are unit-tested in tests/js/shared.test.js.
Here: the data, the build's validation, "See dates" (GET /calendar?topic=...) returning the right
card, the extra step's wiring, and that nothing on the page is read to decide.
"""
import copy
import json
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.main import app
from core import calendar as cal
from core.data import load_menu_items
from scripts import build_menu_map as build

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
MESSAGES = json.loads((EXT / "_locales" / "en" / "messages.json").read_text(encoding="utf-8"))
HINTS = json.loads((ROOT / "data" / "hints.json").read_text(encoding="utf-8"))
ROWS = json.loads((ROOT / "data" / "calendar.json").read_text(encoding="utf-8"))
BY_ID = {h["id"]: h for h in HINTS["hints"]}


def _code(name):
    return "\n".join(l for l in (EXT / name).read_text(encoding="utf-8").splitlines() if not l.strip().startswith("//"))


def _items():
    return [{"id": i} for i in load_menu_items()]


# --------------------------------------------------------------------- the data


def test_hints_for_the_tricky_pages():
    text = lambda item_id: MESSAGES[BY_ID[item_id]["hint"]]["message"]
    assert text("sjpt.registration_history_tuition_bill_print") == "Press 다음 (Next) first to see your bill."
    for item_id in ("sjpt.course_registration", "sjpt.course_withdrawal_application",
                    "sjpt.seasonal_semester_course_request", "sjpt.seasonal_semester_course_drop"):
        assert text(item_id) == "This page only works during its registration period."
    assert text("sjpt.current_semester_grades") == "Grades appear only during the grade-check period (after course evaluation)."
    for item_id in ("library.studyroom_booking", "library.cinemaroom_booking", "library.slounge_booking"):
        assert text(item_id).startswith("Pick a room, then a time.")
    topics = {h["id"]: h["calendar_topic"] for h in HINTS["hints"]}
    assert topics["sjpt.course_registration"] == "course registration"
    assert topics["sjpt.course_withdrawal_application"] == "course withdrawal"
    assert topics["sjpt.seasonal_semester_course_request"] == "course opening request"
    assert topics["sjpt.current_semester_grades"] == "grades"
    assert topics["sjpt.seasonal_semester_course_drop"] is None  # the calendar has no 계절학기 수강포기 rows


def test_build_validates_hints_and_copies_them():
    assert build.check_hints(HINTS, _items(), ROWS, MESSAGES) == []
    assert build.HINTS_COPY.read_text(encoding="utf-8") == build.render_hints(HINTS), "run scripts/build_menu_map.py"


def test_build_rejects_bad_hints():
    good = HINTS["hints"][1]
    broken = {"hints": [
        dict(good, id="sjpt.no_such_page"),                          # unknown item
        dict(good), dict(good),                                      # the same id twice (good itself + 1)
        dict(good, id="sjpt.current_semester_grades", hint="no_such_message"),
        dict(good, id="library.studyroom_booking", calendar_topic="수강신청"),  # not a calendar topic
        dict(good, id="library.cinemaroom_booking", target_selector=""),
        {"id": "library.slounge_booking", "hint": "hint_room_booking"},          # fields missing
    ]}
    problems = build.check_hints(broken, _items(), ROWS, MESSAGES)
    assert len(problems) == 6, problems
    for needle in ("unknown item 'sjpt.no_such_page'", "has two hints", "no_such_message", "'수강신청' is not a related_hint",
                   "target_selector must be", "fields must be exactly"):
        assert any(needle in p for p in problems), needle
    assert build.check_hints({"hints": []}, _items(), ROWS, MESSAGES) == ["hints.json: no hints"]


# --------------------------------------------------------------------- "See dates": the right calendar card


@pytest.mark.parametrize("item_id", [h["id"] for h in HINTS["hints"] if h["calendar_topic"]])
@pytest.mark.parametrize("today", ["2026-03-10", "2026-07-01", "2026-11-29"])
def test_see_dates_opens_that_topics_calendar_card(item_id, today):
    topic = BY_ID[item_id]["calendar_topic"]
    card = cal.topic_answer(topic, today)
    assert card and card["rows"], (topic, today)
    assert {r["related_hint"] for r in card["rows"]} == {topic}  # only that topic's dates
    assert card["today"] == today and card["note"] is None
    pages = [b["item"] for b in card["buttons"] if b["label"] == "calendar_show_page"]
    assert pages == [item_id]  # the card's page button leads back to the hinted page itself
    assert card["buttons"][0] == {"label": "calendar_show_where", "item": "sjpt.academic_schedule_inquiry"}


def test_topic_lookup_is_exact_and_checks_the_date():
    assert cal.topic_answer("no such topic", "2026-11-29") is None
    assert cal.topic_answer("수강신청", "2026-11-29") is None  # topics are the calendar's related_hint names
    with pytest.raises(ValueError, match="today must be a date"):
        cal.topic_answer("grades", "29.11.2026")
    assert cal.topic_answer(" grades ", "2026-11-29") == cal.topic_answer("grades", "2026-11-29")


def test_calendar_endpoint_takes_a_topic():
    client = TestClient(app)
    r = client.get("/calendar", params={"topic": "course withdrawal", "today": "2026-11-29"})
    assert r.status_code == 200
    assert {row["related_hint"] for row in r.json()["rows"]} == {"course withdrawal"}
    assert client.get("/calendar", params={"topic": "nope", "today": "2026-11-29"}).json() is None
    assert client.get("/calendar").json() == {"detail": "missing query parameter: q"}  # unchanged without topic


def test_see_dates_button_asks_for_the_topic_card():
    ui = _code("ui.js")
    assert 'adapter.send({ type: "api:calendarTopic", topic, today: S.localISODate(new Date()) })' in ui
    assert "S.hintCalendarTopic(last)" in ui and 't("hint_see_dates")' in ui
    widget = _code("widget.js")
    assert "S.hintCalendarTopic(state.last)" in widget and "ui.showCalendarTopic(topic)" in widget
    bg = _code("background.js")
    assert '"api:calendarTopic": (m) => calendarCard({ topic: m.topic }, m.today)' in bg
    assert '{ topic: String(query.topic || "") }' in bg


# --------------------------------------------------------------------- the optional extra step


def test_extra_step_highlights_the_hint_button_with_the_normal_frame():
    bg = _code("background.js")
    end = bg.split("async function endGuide(", 1)[1].split("\n}\n", 1)[0]
    assert "S.hintFor(await hintRules(), before.targetId)" in end
    assert "info.target_selector && opts.tabId !== undefined" in end  # only when the hint has a button
    assert "scheduleExtra(extra.tabId)" in end
    assert 'type: "hint:show", extra' in bg
    # it ends when the button is clicked, on Stop, on a new guide and with the widget's ×
    assert '"hint:clicked": () => clearExtra()' in bg
    assert "await clearExtra(); return endGuide(\"stopped\");" in bg
    assert "await chrome.storage.session.remove(EXTRA);" in bg.split("async function startGuide(", 1)[1].split("\n}\n", 1)[0]
    assert "await clearExtra();" in bg.split("async function closeWidget()", 1)[1].split("\n}\n", 1)[0]
    # shown again after a page load in that tab
    refresh = bg.split("async function refreshIfGuiding(", 1)[1].split("\n}\n", 1)[0]
    assert "extra.tabId === tabId" in refresh and "scheduleExtra(tabId)" in refresh
    content = _code("content.js")
    assert 'case "hint:show"' in content and "showPointer([item], 0, msg.extra.startedAt, false)" in content
    assert "item.extra ? findBySelector(item) : findElement(item)" in content  # same frame + arrow (track())
    assert 'C.send({ type: "hint:clicked" })' in content
    finished = [h for h in HINTS["hints"] if h["target_selector"]]
    assert all(MESSAGES[h["hint"]] for h in finished)


def test_hints_never_read_the_page():
    content = _code("content.js")
    finder = content.split("function findBySelector(item) {", 1)[1].split("\n  }\n", 1)[0]
    for reading in ("textContent", "innerText", "originalText", "getAttribute", "value"):
        assert reading not in finder, reading
    shared = (EXT / "shared.js").read_text(encoding="utf-8")
    hint_for = shared.split("function hintFor(hints, targetId) {", 1)[1].split("\n  }\n", 1)[0]
    assert re.findall(r"\b(document|window|el)\b", hint_for) == []  # data only: hints + the item id
    # the hint message goes to the UI as a key; no page text in guideLast
    end = _code("background.js").split("async function endGuide(", 1)[1].split("\n}\n", 1)[0]
    assert "hint: info ? info.hint : null, calendarTopic: info ? info.calendar_topic : null" in end


def test_answers_json_no_longer_has_done_hints():
    answers = json.loads((ROOT / "data" / "answers.json").read_text(encoding="utf-8"))
    assert "done_hints" not in answers
    broken = copy.deepcopy(answers)
    broken["done_hints"] = {}
    assert any("moved to data/hints.json" in p for p in build.check_answers(broken, _items(), MESSAGES))


# --------------------------------------------------------------------- 등록이력조회/고지서출력: the BOTTOM 다음 button

BOTTOM_NEXT = 'a[id*="STUDSucRgstMasterSelfQ"][id$="_btn_next2"]'  # from the live page (match_count 1)
TOP_NEXT_ID_ENDS = "_btn_next"                                    # the top 다음: must never match


def _matches(selector, tag, element_id):
    """Enough of CSS for `tag[id*=".."][id$=".."][id^=".."][id=".."]` selectors."""
    m = re.fullmatch(r'([a-z]+)((?:\[id[*$^]?="[^"]*"\])+)', selector)
    assert m, f"unexpected selector shape: {selector}"
    if m.group(1) != tag:
        return False
    tests = {"*": lambda v: v in element_id, "$": element_id.endswith, "^": element_id.startswith, "": lambda v: v == element_id}
    return all(tests[op](value) for op, value in re.findall(r'\[id([*$^]?)="([^"]*)"\]', m.group(2)))


def test_bill_page_highlights_only_the_bottom_next_button():
    selector = BY_ID["sjpt.registration_history_tuition_bill_print"]["target_selector"]
    assert selector == BOTTOM_NEXT
    prefix = "mf_wfrMain_SELF_STUDSELF_SUB_40SCH_SUB_STUDSucRgstMasterSelfQ"  # WebSquare-style id (any prefix)
    assert _matches(selector, "a", prefix + "_btn_next2")
    assert not _matches(selector, "a", prefix + TOP_NEXT_ID_ENDS)                 # the top 다음 button
    assert not _matches(selector, "a", "mf_wfrMain_OtherPage_btn_next2")          # another page's button
    assert not _matches(selector, "input", prefix + "_btn_next2")
    # $= anchors the end: no id ending in "_btn_next" can end in "_btn_next2"
    assert not selector.endswith('_btn_next"]') and '$="_btn_next2"' in selector
    # the copy the extension reads has it too (JSON-escaped quotes)
    copy = {h["id"]: h for h in json.loads(build.HINTS_COPY.read_text(encoding="utf-8"))["hints"]}
    assert copy["sjpt.registration_history_tuition_bill_print"]["target_selector"] == BOTTOM_NEXT
