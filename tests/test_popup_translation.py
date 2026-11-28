# AI-generated — to be rewritten by me
"""Problem G: pop-up translation + the Sejong glossary.

The trigger rules, text extraction, glossary protection (성적 never becomes "sexual") and the
overlay placement are unit-tested in tests/js/shared.test.js (run by test_extension_js.py).
Here: the glossary build, privacy (no network, no logging for pop-up text) and the overlay's look.
"""
import json
import re
import subprocess
from pathlib import Path

import pytest

from scripts import build_menu_map as build

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"


def _popup_section():
    content = (EXT / "content.js").read_text(encoding="utf-8")
    start = content.index("// ---------------------------------------------------------------- pop-up translation")
    end = content.index("// ---------------------------------------------------------------- events")
    return content[start:end]


def _code(text):
    return "\n".join(line for line in text.splitlines() if not line.strip().startswith("//"))


# --------------------------------------------------------------------- glossary


def test_glossary_has_the_sejong_terms():
    terms = {t["ko"]: t["en"] for t in json.loads((ROOT / "data" / "glossary.json").read_text(encoding="utf-8"))["terms"]}
    expected = {
        "성적": "grades", "학점": "credits", "수강신청": "course registration", "수강정정": "add/drop",
        "수강변경": "add/drop", "휴학": "leave of absence", "복학": "return to school", "등록금": "tuition",
        "고지서": "bill", "분납": "installment", "장학": "scholarship", "학사일정": "academic calendar",
        "개강": "start of semester", "종강": "last day of classes", "계절학기": "summer/winter session",
        "강의평가": "course evaluation", "졸업": "graduation", "학적": "student record", "전공": "major",
        "교양": "general education", "재수강": "retake", "신청": "application", "조회": "view", "기간": "period",
        "열람실": "reading room", "스터디룸": "study room", "서비스 기간이 아닙니다": "not open right now",
    }
    assert {k: terms.get(k) for k in expected} == expected
    assert build.check_glossary(json.loads((ROOT / "data" / "glossary.json").read_text(encoding="utf-8"))) == []


def test_extension_glossary_is_built_and_up_to_date():
    items, _ = build.build()
    source = json.loads(build.GLOSSARY.read_text(encoding="utf-8"))
    assert build.GLOSSARY_COPY.read_text(encoding="utf-8") == build.render_glossary(build.merge_glossary(source, items)), \
        "run scripts/build_menu_map.py"
    terms = json.loads(build.GLOSSARY_COPY.read_text(encoding="utf-8"))["terms"]
    menu = [t for t in terms if t["from"] == "menu"]
    assert len(menu) > 100  # every menu name_ko -> name_en from data/raw/*.json
    assert all("(home)" not in t["en"] and not re.search(r"[가-힣]", t["en"]) for t in terms)
    assert len({t["ko"] for t in terms}) == len(terms)


def test_merge_glossary_hand_terms_win_and_ambiguous_menu_names_are_left_out():
    items = [
        {"name_ko": "성적", "name_en": "Grades menu (home)"},
        {"name_ko": "휴학신청", "name_en": "Leave Application (home)"},
        {"name_ko": "공지", "name_en": "Notices"},
        {"name_ko": "공지", "name_en": "Announcements"},
        {"name_ko": "더보기", "name_en": "More seat status"},
        {"name_ko": "e-Campus", "name_en": "e-Campus"},
    ]
    merged = build.merge_glossary({"terms": [{"ko": "성적", "en": "grades"}], "menu_skip": ["더보기"]}, items)
    assert merged["terms"] == [{"ko": "성적", "en": "grades", "from": "glossary"},
                               {"ko": "휴학신청", "en": "Leave Application", "from": "menu"}]


def test_check_glossary_reports_bad_terms():
    problems = build.check_glossary({"terms": [{"ko": "grades", "en": "x"}, {"ko": "성적", "en": ""},
                                               {"ko": "학점", "en": "credits"}, {"ko": "학점", "en": "points"},
                                               {"ko": "졸업", "en": "졸업"}]})
    assert len(problems) == 4, problems


# --------------------------------------------------------------------- privacy: no network


def test_popup_text_never_leaves_the_frame():
    section = _code(_popup_section())
    # the only messages the pop-up code sends carry no page text
    assert set(re.findall(r'C\.send\(\{ type: "([^"]+)"', section)) == {"ui:translationCss"}
    assert len(re.findall(r"C\.send\(", section)) == 1
    for banned in ("fetch(", "XMLHttpRequest", "sendBeacon", "WebSocket", "chrome.", "console.", "localStorage",
                   "storageSet", "postMessage"):
        assert banned not in section, banned
    assert "L.translate(" in section and "L.download(" in section  # dialog_bridge.js: on-device only
    bridge = (EXT / "dialog_bridge.js").read_text(encoding="utf-8")
    assert "Translator.create" in bridge and "S.translateWithGlossary(" in bridge


def test_backend_and_background_never_see_popup_text():
    bg = (EXT / "background.js").read_text(encoding="utf-8")
    assert '"popup:found"' not in bg and '"translate:libre"' not in bg and "translateLibre" not in bg
    assert '"glossary:get": () => glossaryTerms()' in bg  # takes no argument from the page
    for js in EXT.glob("*.js"):
        assert "TRANSLATE_URL" not in js.read_text(encoding="utf-8"), js.name
    hook = _code((EXT / "page_hook.js").read_text(encoding="utf-8"))
    for banned in ("fetch(", "XMLHttpRequest", "sendBeacon", "console.", "postMessage", "chrome."):
        assert banned not in hook, banned
    # only alert() and confirm() are wrapped, and their return value is passed back unchanged
    assert 'const NAMES = ["alert", "confirm"];' in hook
    assert "return fn.call(this, shown || text, ...rest);" in hook


# --------------------------------------------------------------------- overlay


def test_overlay_is_our_own_dark_box_in_a_closed_shadow_root():
    section = _popup_section()
    assert 'attachShadow({ mode: "closed" })' in section
    assert 't("popup_translated_by")' in section and '"×"' in section and 't("close")' in section
    assert "S.placeTranslation(" in section and "innerHTML" not in section
    css = (EXT / "translation.css").read_text(encoding="utf-8")
    assert css.startswith("/* AI-generated")
    lowered = re.sub(r"/\*.*?\*/", "", css, flags=re.S).lower()  # declarations only, not comments
    for red in ("#c3002f", "red", "#d00", "#f00", "crimson"):
        assert not re.search(rf"(?<![\w-]){re.escape(red)}(?![\w-])", lowered), red
    assert "background: #1c1f24" in css and "color: #e6edf3" in css  # the widget's dark tokens (ui.css)
    host = (EXT / "content.css").read_text(encoding="utf-8").split("sejong-nav-translation {", 1)[1].split("}", 1)[0]
    assert "position: fixed !important" in host and "all: initial !important" in host


def test_overlay_goes_away_with_the_popup_and_on_shutdown():
    section = _popup_section()
    scan = section.split("function scanPopups() {", 1)[1].split("\n  }\n", 1)[0]
    assert "removeOverlay()" in scan and "findPopup()" in scan
    shutdown = (EXT / "content.js").read_text(encoding="utf-8").split("instance.shutdown = () => {", 1)[1].split("\n  };", 1)[0]
    assert "removeOverlay()" in shutdown and 'removeEventListener("scroll", onViewportChange' in shutdown


def test_every_overlay_string_comes_from_messages_json():
    section = _code(_popup_section())
    # makeNode(tag, cls, TEXT): the text is a t("...") call, a variable, or a symbol (×, — ) — never English
    for literal in re.findall(r'makeNode\("[a-z]+", (?:"[a-z]+"|null), "([^"]*)"\)', section):
        assert not re.search(r"[A-Za-z]", literal), literal
    assert not re.search(r'textContent = "[A-Za-z]', section)


# --------------------------------------------------------------------- alert()/confirm(): hook + bridge

JSC = Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc")


def _manifest():
    return json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))


def test_hook_runs_in_the_page_world_and_the_bridge_is_ready_before_the_site_scripts():
    scripts = _manifest()["content_scripts"]
    main = [s for s in scripts if s.get("world") == "MAIN"]
    assert len(main) == 1 and main[0]["js"] == ["page_hook.js"]
    assert main[0]["run_at"] == "document_start" and main[0]["all_frames"] and main[0]["match_about_blank"]
    # the bridge: isolated world (chrome.* API), also document_start, with what it needs before it
    bridge = next(s for s in scripts if "dialog_bridge.js" in s["js"])
    assert bridge.get("world", "ISOLATED") == "ISOLATED" and bridge["run_at"] == "document_start"
    assert bridge["js"] == ["config.js", "shared.js", "context.js", "i18n.js", "dialog_bridge.js"]
    assert bridge["matches"] == main[0]["matches"] and bridge["all_frames"] and bridge["match_about_blank"]
    # no <script src> injection (needs web_accessible_resources and the site's CSP can block it)
    assert "web_accessible_resources" not in _manifest()
    for name in ("page_hook.js", "dialog_bridge.js", "content.js"):
        assert "createElement(\"script\")" not in (EXT / name).read_text(encoding="utf-8"), name
    # tabs open before the extension loaded: background.js injects the same files, same worlds
    bg = (EXT / "background.js").read_text(encoding="utf-8")
    assert "files: CONTENT_FILES.main, world: \"MAIN\"" in bg
    assert "files: CONTENT_FILES.early.concat(CONTENT_FILES.isolated)" in bg


def test_bridge_protocol_uses_shared_dom_attributes_not_event_detail():
    hook = _code((EXT / "page_hook.js").read_text(encoding="utf-8"))
    bridge = _code((EXT / "dialog_bridge.js").read_text(encoding="utf-8"))
    for name in ("data-sejong-nav-dialog", "data-sejong-nav-dialog-reply"):
        assert f'"{name}"' in hook and f'"{name}"' in bridge, name
    assert 'new Event("sejong-nav-dialog")' in hook and "detail" not in hook and "postMessage" not in hook
    assert 'document.addEventListener("sejong-nav-dialog", onPageDialog)' in bridge
    assert 'removeEventListener("sejong-nav-dialog", onPageDialog)' in bridge  # on extension reload
    assert "data-sejong-nav-hook" in hook and "data-sejong-nav-bridge" in bridge  # the console check
    for banned in ("fetch(", "XMLHttpRequest", "sendBeacon", "console.", "localStorage", "storageSet", "postMessage"):
        assert banned not in bridge, banned
    assert set(re.findall(r'C\.send\(\{ type: "([^"]+)"', bridge)) == {"glossary:get"}


@pytest.mark.skipif(not JSC.exists(), reason="needs macOS JavaScriptCore (jsc)")
def test_alert_bridge_end_to_end(tmp_path):
    test = (ROOT / "tests" / "js" / "dialog_bridge.test.js").read_text(encoding="utf-8")
    prelude, tests = test.split("// ==== TESTS", 1)
    script = tmp_path / "bridge.js"
    script.write_text(
        "const EN_MESSAGES = " + (EXT / "_locales" / "en" / "messages.json").read_text(encoding="utf-8") + ";\n"
        + "const GLOSSARY = " + (EXT / "data" / "glossary.json").read_text(encoding="utf-8") + ";\n"
        + "const PHRASEBOOK = " + (EXT / "data" / "phrasebook.json").read_text(encoding="utf-8") + ";\n"
        + prelude + "\n"
        + "\n".join((EXT / f).read_text(encoding="utf-8") for f in ("shared.js", "context.js", "i18n.js", "dialog_bridge.js", "page_hook.js"))
        + "\n" + tests, encoding="utf-8")
    proc = subprocess.run([str(JSC), str(script)], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    lines = [line for line in proc.stdout.splitlines() if line.startswith("RESULT ")]
    assert lines, proc.stdout + proc.stderr
    result = json.loads(lines[0][7:])
    assert result["failures"] == [] and result["passed"] == 11, result


# --------------------------------------------------------------------- phrasebook


def test_phrasebook_is_checked_and_copied():
    source = json.loads(build.PHRASEBOOK.read_text(encoding="utf-8"))
    assert build.check_phrasebook(source) == []
    assert build.PHRASEBOOK_COPY.read_text(encoding="utf-8") == build.render_phrasebook(source), "run scripts/build_menu_map.py"
    english = {build.normalize_phrase(ko): p["en"] for p in source["phrases"] for ko in ([p["ko"]] if isinstance(p["ko"], str) else p["ko"])}
    assert english[build.normalize_phrase("서비스 기간이 아닙니다.")] == "This service is not open right now."
    assert english[build.normalize_phrase("조회된 내역이 없습니다.")] == "No records found."
    assert english[build.normalize_phrase("저장되었습니다.")] == "Saved."
    assert english[build.normalize_phrase("세션이 만료되었습니다.")] == "Your session has expired."
    assert english[build.normalize_phrase("로그인이 필요합니다.")] == "Please log in first."


def test_check_phrasebook_reports_bad_entries():
    problems = build.check_phrasebook({"phrases": [
        {"ko": "저장되었습니다.", "en": "Saved."},
        {"ko": ["저장 되었습니다!"], "en": "Saved again."},  # the same message after normalizing
        {"ko": "Saved", "en": "Saved."},                     # not Korean
        {"ko": "삭제되었습니다.", "en": "삭제"},              # en not English
        {"ko": [], "en": "Empty."},
    ]})
    assert len(problems) == 4, problems
    assert build.check_phrasebook({"phrases": []}) == ["phrasebook.json: no phrases"]


@pytest.mark.skipif(not JSC.exists(), reason="needs macOS JavaScriptCore (jsc)")
def test_phrase_normalizing_is_the_same_in_python_and_js(tmp_path):
    samples = ["서비스 기간이 아닙니다.", " 조회된  내역이\n없습니다!! ", "「저장」되었습니다… (OK)", "로그인 후 이용 가능합니다~",
               "세션이 만료되었습니다. 다시 로그인해 주세요.", "※ 권한이 없습니다 ★", "１２３ 신청"]
    phrasebook = json.loads(build.PHRASEBOOK.read_text(encoding="utf-8"))
    samples += [ko for p in phrasebook["phrases"] for ko in ([p["ko"]] if isinstance(p["ko"], str) else p["ko"])]
    script = tmp_path / "norm.js"
    script.write_text((EXT / "shared.js").read_text(encoding="utf-8") + "\n"
                      + f"print(JSON.stringify({json.dumps(samples, ensure_ascii=False)}.map(globalThis.SejongShared.normalizePhrase)));",
                      encoding="utf-8")
    proc = subprocess.run([str(JSC), str(script)], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout.strip().splitlines()[-1]) == [build.normalize_phrase(s) for s in samples]
