# AI-generated — to be rewritten by me
"""Merge data/raw/*.json into data/menu_map.json (and the extension's copy).

    .venv/bin/python scripts/build_menu_map.py           # build, validate, write, print a summary
    .venv/bin/python scripts/build_menu_map.py --check   # only check that menu_map.json is up to date

data/raw/<site>.json holds the items recorded from one live site: a JSON list
(or {"items": [...]}) of objects with exactly the fields in FIELDS. The raw
files have one top-level tree per menu group and no links between sites, so the
build adds the links that routing needs:

  * portal.root (the portal main page) is added, and every portal item without a
    parent hangs under it. Every route starts there (ROOT_ID in extension/config.js).
  * Every top-level item of another site hangs under that site's ENTRY_POINTS item.
    portal.sjpt opens SJPT in a new tab, so all SJPT top tabs hang under it, and a
    route from the portal to any SJPT item has to go through portal.sjpt
    (likewise e-Campus under portal.ecampus and the library under portal.library).

Checks (the build stops and lists every problem): field names and types, known
sites, unique ids, every parent_id exists, no cycles, a single root, links
between sites only through ENTRY_POINTS, and no URL with a login token or
session in its query (libseat links carry ?token=...: store them without it).

The output adds one derived field, label_en: the English label users see
(core.models.display_label_en: the site's own English label, else name_en without
a note like "(home)" that only tells our items apart).

data/answers.json (answer cards, hand-written) is checked against the built items
and extension/_locales/en/messages.json, and copied to extension/data/answers.json.
data/calendar_rules.json and data/calendar.json (the academic calendar, core/calendar.py) are
checked the same way: item ids exist, message keys exist, every row's related_hint has a page
(or is listed in HINTS_WITHOUT_PAGE).

data/glossary.json (Sejong terms for the pop-up translation, hand-written) is checked and merged
with every menu item's name_ko -> name_en (without a note like "(home)"); a Korean name with two
different English names is left out. The result goes to extension/data/glossary.json.

data/hints.json (in-page hints, hand-written) is checked: every id is a menu item (once), every
hint a message key, target_selector null or a CSS selector, calendar_topic null or a topic the
calendar has rows for (core.calendar.topic_answer finds them). Copied to extension/data/hints.json.

data/phrasebook.json (whole messages with a ready English sentence, hand-written) is checked:
Korean ko (a string or a list), English en, and no message twice after normalize_phrase
(spaces and punctuation ignored, as in extension/shared.js). Copied to extension/data/phrasebook.json.
"""
from __future__ import annotations

import argparse
import html
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from core.models import SITES, display_label_en  # noqa: E402  (needs the sys.path line above)

RAW_DIR = ROOT / "data" / "raw"
OUTPUT = ROOT / "data" / "menu_map.json"
EXTENSION_COPY = ROOT / "extension" / "data" / "menu_map.json"
ANSWERS = ROOT / "data" / "answers.json"
CALENDAR = ROOT / "data" / "calendar.json"
CALENDAR_RULES = ROOT / "data" / "calendar_rules.json"
# related_hint values with no menu page of their own: the card shows only the 학사일정 button.
HINTS_WITHOUT_PAGE = {"semester start", "semester end", "midterm exams", "instruction days",
                      "course retake", "tuition payment certificate"}
ANSWERS_COPY = ROOT / "extension" / "data" / "answers.json"
GLOSSARY = ROOT / "data" / "glossary.json"
GLOSSARY_COPY = ROOT / "extension" / "data" / "glossary.json"
HANGUL = re.compile(r"[가-힣]")
HINTS = ROOT / "data" / "hints.json"
HINTS_COPY = ROOT / "extension" / "data" / "hints.json"
HINT_FIELDS = {"id", "hint", "target_selector", "calendar_topic"}
PHRASEBOOK = ROOT / "data" / "phrasebook.json"
PHRASEBOOK_COPY = ROOT / "extension" / "data" / "phrasebook.json"
MESSAGES = ROOT / "extension" / "_locales" / "en" / "messages.json"
# A query parameter that identifies a login or a person: never stored (privacy).
SENSITIVE_QUERY = re.compile(r"[?&;](token|session|sessionid|sid|jsessionid|auth|ticket|key)=", re.IGNORECASE)

# Field name -> allowed JSON types. The output keeps this order.
STR, OPT_STR = (str,), (str, type(None))
FIELDS = {
    "id": STR, "site": STR, "name_ko": STR, "name_en": STR, "name_en_site": OPT_STR,
    "parent_id": OPT_STR, "url": OPT_STR, "selector_desktop": OPT_STR, "selector_mobile": OPT_STR,
    "mobile_path_note": OPT_STR, "frame": OPT_STR, "opens_new_tab": (bool,),
    "description": STR, "keywords": (list,),
}

# Output field order: FIELDS with the derived label_en after name_en_site.
OUTPUT_ORDER = [f for f in FIELDS]
OUTPUT_ORDER.insert(OUTPUT_ORDER.index("name_en_site") + 1, "label_en")

ROOT_ID = "portal.root"
SYNTHETIC_ROOT = {
    "id": ROOT_ID, "site": "portal", "name_ko": "세종대학교 포털", "name_en": "Sejong University Portal",
    "name_en_site": None, "parent_id": None, "url": "https://portal.sejong.ac.kr",
    "selector_desktop": None, "selector_mobile": None, "mobile_path_note": None, "frame": None,
    "opens_new_tab": False,
    "description": "Portal main page after login. Entry point to SJPT, e-Campus and the library.",
    "keywords": ["portal", "bosh sahifa", "asosiy sahifa", "home", "main page", "포털", "메인"],
}
# site -> the portal item that opens it (both open in a new tab). Top-level items of the
# site hang under it, so routes into the site always pass through it.
ENTRY_POINTS = {"sjpt": "portal.sjpt", "ecampus": "portal.ecampus", "library": "portal.library"}

COMMENT = ("AI-generated — to be rewritten by me. GENERATED by scripts/build_menu_map.py from "
           "data/raw/*.json: edit those files, not this one. portal.root is added by the build, "
           "and the top-level items of each site are linked to the portal item that opens it.")


class MenuMapError(ValueError):
    """The raw data is invalid. ``problems`` lists every issue found."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("\n".join(problems))
        self.problems = problems


def read_raw(raw_dir: Path) -> list[tuple[str, dict]]:
    """[(file name, raw item)] from every *.json in raw_dir, in file-name order."""
    entries = []
    for path in sorted(raw_dir.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        items = data["items"] if isinstance(data, dict) else data
        if not isinstance(items, list):
            raise MenuMapError([f"{path.name}: expected a list of items"])
        entries += [(path.name, item) for item in items]
    return entries


def _shape_problems(source: str, item) -> list[str]:
    if not isinstance(item, dict):
        return [f"{source}: item is not an object: {item!r}"]
    where = f"{source}: {item.get('id', '<no id>')!r}"
    problems = []
    missing = [f for f in FIELDS if f not in item]
    extra = [f for f in item if f not in FIELDS]
    if missing:
        problems.append(f"{where} is missing fields {missing}")
    if extra:
        problems.append(f"{where} has unknown fields {extra}")
    for field, types in FIELDS.items():
        if field in item and not isinstance(item[field], types):
            problems.append(f"{where}: {field} has type {type(item[field]).__name__}")
    for field in ("id", "name_ko", "name_en"):
        if isinstance(item.get(field), str) and not item[field].strip():
            problems.append(f"{where}: {field} is empty")
    keywords = item.get("keywords")
    if isinstance(keywords, list) and not all(isinstance(k, str) and k.strip() for k in keywords):
        problems.append(f"{where}: keywords must be non-empty strings")
    if isinstance(item.get("site"), str) and item["site"] not in SITES:
        problems.append(f"{where}: unknown site {item['site']!r}")
    if isinstance(item.get("url"), str) and SENSITIVE_QUERY.search(item["url"]):
        problems.append(f"{where}: url carries a login token or session; store it without the query")
    return problems


def find_cycles(items: dict[str, dict]) -> list[list[str]]:
    """Every parent_id cycle, each as [id, ..., id] (the first id repeated at the end)."""
    state: dict[str, str] = {}  # id -> "open" while walking up from it, "done" afterwards
    cycles = []
    for start in sorted(items):
        chain = []
        node = start
        while node in items and state.get(node) is None:
            state[node] = "open"
            chain.append(node)
            node = items[node]["parent_id"]
        if node in items and state.get(node) == "open":
            cycles.append(chain[chain.index(node):] + [node])
        for visited in chain:
            state[visited] = "done"
    return cycles


def build(raw_dir: Path = RAW_DIR) -> tuple[list[dict], dict]:
    """Merge and validate. Returns (items in output order, summary numbers).

    Raises:
        MenuMapError: listing every problem, if anything is wrong.
    """
    entries = read_raw(raw_dir)
    problems = [p for source, item in entries for p in _shape_problems(source, item)]
    if problems:
        raise MenuMapError(problems)

    items: dict[str, dict] = {}
    sources: dict[str, str] = {}
    for source, raw in entries:
        if raw["id"] in items:
            problems.append(f"{source}: duplicate id {raw['id']!r} (also in {sources[raw['id']]})")
            continue
        items[raw["id"]] = {field: raw[field] for field in FIELDS}
        sources[raw["id"]] = source
    if ROOT_ID in items:
        problems.append(f"{sources[ROOT_ID]}: {ROOT_ID!r} is added by the build; remove it from the raw data")
    for site, entry in ENTRY_POINTS.items():
        if entry not in items:
            problems.append(f"entry point {entry!r} for site {site!r} is not in the raw data")
    if problems:
        raise MenuMapError(problems)

    # Link the top-level items: portal ones under portal.root, other sites under their entry point.
    linked = Counter()
    for item in items.values():
        if item["parent_id"] is not None:
            continue
        if item["site"] == "portal":
            item["parent_id"] = ROOT_ID
        elif item["site"] in ENTRY_POINTS:
            item["parent_id"] = ENTRY_POINTS[item["site"]]
        else:
            problems.append(f"{item['id']!r}: site {item['site']!r} has no entry point in ENTRY_POINTS")
            continue
        linked[item["site"]] += 1
    items = {ROOT_ID: dict(SYNTHETIC_ROOT), **items}

    for item in items.values():
        parent = item["parent_id"]
        if parent is not None and parent not in items:
            problems.append(f"{item['id']!r}: parent_id {parent!r} does not exist")
        elif parent is not None and items[parent]["site"] != item["site"]:
            allowed = item["site"] in ENTRY_POINTS and parent == ENTRY_POINTS[item["site"]]
            if not allowed:
                problems.append(f"{item['id']!r} ({item['site']}) has parent {parent!r} on another site; "
                                f"sites may only link through ENTRY_POINTS")
    if problems:
        raise MenuMapError(problems)
    problems += [f"cycle: {' -> '.join(c)}" for c in find_cycles(items)]
    roots = [i["id"] for i in items.values() if i["parent_id"] is None]
    if roots != [ROOT_ID]:
        problems.append(f"expected exactly one root ({ROOT_ID}), found {roots}")
    if problems:
        raise MenuMapError(problems)

    for item in items.values():  # derived: what users see (never "(home)")
        item["label_en"] = display_label_en(item["name_en"], item["name_en_site"])
    ordered = [{k: i[k] for k in OUTPUT_ORDER} for i in items.values()]
    summary = {
        "files": sorted({source for source, _ in entries}),
        "items": len(ordered),
        "per_site": dict(Counter(i["site"] for i in ordered)),
        "linked": dict(linked),
        "no_english_site_label": dict(Counter(i["site"] for i in ordered[1:] if i["name_en_site"] is None)),
        "text_fallback_only": sorted(i["id"] for i in ordered[1:]
                                     if not i["selector_desktop"] and not i["selector_mobile"]),
        "opens_new_tab": sum(i["opens_new_tab"] for i in ordered),
        "html_entities": sorted(i["id"] for i in ordered
                                if i["name_en_site"] and html.unescape(i["name_en_site"]) != i["name_en_site"]),
        "max_depth": max(_depth(items, i["id"]) for i in ordered),
    }
    return ordered, summary


def check_answers(answers: dict, items: list[dict], messages: dict) -> list[str]:
    """Problems in data/answers.json: unknown item ids or message keys, empty triggers."""
    ids = {i["id"] for i in items}
    problems = []
    seen = set()
    for answer in answers.get("answers", []):
        aid = answer.get("id")
        if not aid or aid in seen:
            problems.append(f"answers.json: missing or duplicate answer id {aid!r}")
        seen.add(aid)
        if answer.get("message") not in messages:
            problems.append(f"answers.json: {aid}: message {answer.get('message')!r} is not in messages.json")
        if not answer.get("triggers") or not all(isinstance(t, str) and t.strip() for t in answer["triggers"]):
            problems.append(f"answers.json: {aid}: triggers must be non-empty strings")
        for action in answer.get("actions", []):
            if action.get("item") not in ids:
                problems.append(f"answers.json: {aid}: unknown item {action.get('item')!r}")
            if action.get("label") not in messages:
                problems.append(f"answers.json: {aid}: label {action.get('label')!r} is not in messages.json")
    if "done_hints" in answers:
        problems.append("answers.json: done_hints moved to data/hints.json")
    return problems


def check_hints(hints: dict, items: list[dict], calendar_rows: list[dict], messages: dict) -> list[str]:
    """Problems in data/hints.json: unknown or repeated item ids, unknown message keys, a bad
    target_selector, or a calendar_topic the calendar has no rows for."""
    ids = {i["id"] for i in items}
    topics = {r.get("related_hint") for r in calendar_rows if r.get("related_hint")}
    problems, seen = [], set()
    entries = hints.get("hints")
    if not isinstance(entries, list) or not entries:
        return ["hints.json: no hints"]
    for i, h in enumerate(entries):
        if not isinstance(h, dict) or set(h) != HINT_FIELDS:
            problems.append(f"hints.json: hint {i}: fields must be exactly {sorted(HINT_FIELDS)}")
            continue
        hid = h["id"]
        if hid not in ids:
            problems.append(f"hints.json: unknown item {hid!r}")
        if hid in seen:
            problems.append(f"hints.json: {hid!r} has two hints")
        seen.add(hid)
        if h["hint"] not in messages:
            problems.append(f"hints.json: {hid}: hint {h['hint']!r} is not in messages.json")
        sel = h["target_selector"]
        if sel is not None and (not isinstance(sel, str) or not sel.strip() or sel.strip() != sel):
            problems.append(f"hints.json: {hid}: target_selector must be null or a CSS selector")
        topic = h["calendar_topic"]
        if topic is not None and topic not in topics:
            problems.append(f"hints.json: {hid}: calendar_topic {topic!r} is not a related_hint in calendar.json")
    return problems


def render_hints(hints: dict) -> str:
    """The exact text of extension/data/hints.json (the hints only, one per line)."""
    lines = [json.dumps({k: h[k] for k in ("id", "hint", "target_selector", "calendar_topic")}, ensure_ascii=False)
             for h in hints["hints"]]
    return ('{\n "_comment": "Copied by scripts/build_menu_map.py from data/hints.json. Do not edit.",\n'
            ' "hints": [\n  ' + ",\n  ".join(lines) + "\n ]\n}\n")


def check_calendar(rules: dict, rows: list[dict], items: list[dict], messages: dict) -> list[str]:
    """Problems in data/calendar_rules.json (+ calendar.json): unknown item ids or message keys,
    a related_hint that is neither mapped to a page nor in HINTS_WITHOUT_PAGE, bad rows."""
    ids = {i["id"] for i in items}
    problems = []
    for name, item_id in [("calendar_item", rules.get("calendar_item"))] + [
            (f"hint_items[{hint!r}]", item) for hint, item in rules.get("hint_items", {}).items()] + [
            (f"concept {c['id']}", c["item"]) for c in rules.get("concepts", []) if c.get("item")]:
        if item_id not in ids:
            problems.append(f"calendar_rules.json: {name}: unknown item {item_id!r}")
    for key in [c["note"] for c in rules.get("concepts", []) if c.get("note")] + [
            "calendar_break_note", "calendar_show_where", "calendar_show_page"]:
        if key not in messages:
            problems.append(f"calendar_rules.json: message {key!r} is not in messages.json")
    seen = set()
    for row in rows:
        rid = row.get("id")
        if rid in seen:
            problems.append(f"calendar.json: duplicate id {rid!r}")
        seen.add(rid)
        if not (isinstance(row.get("start"), str) and isinstance(row.get("end"), str) and row["start"] <= row["end"]):
            problems.append(f"calendar.json: {rid}: start/end must be dates with start <= end")
        hint = row.get("related_hint")
        if hint and hint not in rules.get("hint_items", {}) and hint not in HINTS_WITHOUT_PAGE:
            problems.append(f"calendar.json: {rid}: related_hint {hint!r} has no page in calendar_rules.json hint_items")
    return problems


def render_answers(answers: dict) -> str:
    """The exact text of extension/data/answers.json."""
    return json.dumps(answers, ensure_ascii=False, indent=1) + "\n"


def check_glossary(glossary: dict) -> list[str]:
    """Problems in data/glossary.json: each term needs Korean ko, English en, no duplicates."""
    problems, seen = [], set()
    for i, term in enumerate(glossary.get("terms", [])):
        ko, en = term.get("ko"), term.get("en")
        if not isinstance(ko, str) or not HANGUL.search(ko) or not isinstance(en, str) or not en.strip():
            problems.append(f"glossary.json: term {i}: needs a Korean 'ko' and a non-empty 'en' ({term!r})")
        elif HANGUL.search(en):
            problems.append(f"glossary.json: {ko!r}: 'en' must not contain Korean")
        elif " ".join(ko.split()) in seen:
            problems.append(f"glossary.json: duplicate term {ko!r}")
        else:
            seen.add(" ".join(ko.split()))
    if not glossary.get("terms"):
        problems.append("glossary.json: no terms")
    skip = glossary.get("menu_skip", [])
    if not isinstance(skip, list) or not all(isinstance(k, str) and HANGUL.search(k) for k in skip):
        problems.append("glossary.json: menu_skip must be a list of Korean menu names")
    return problems


def normalize_phrase(text: str) -> str:
    """A message as the phrasebook compares it: NFC, without spaces, punctuation or symbols.
    Same rule as S.normalizePhrase in extension/shared.js (/[\\s\\p{P}\\p{S}]/gu)."""
    return "".join(c for c in unicodedata.normalize("NFC", text)
                   if not (c.isspace() or unicodedata.category(c)[0] in "PSZ"))


def check_phrasebook(phrasebook: dict) -> list[str]:
    """Problems in data/phrasebook.json: Korean ko (string or list), English en, no duplicates."""
    problems, seen = [], {}
    phrases = phrasebook.get("phrases")
    if not isinstance(phrases, list) or not phrases:
        return ["phrasebook.json: no phrases"]
    for i, entry in enumerate(phrases):
        variants = entry.get("ko")
        variants = [variants] if isinstance(variants, str) else variants
        en = entry.get("en")
        if not isinstance(en, str) or not en.strip() or HANGUL.search(en):
            problems.append(f"phrasebook.json: phrase {i}: 'en' must be English text ({entry!r})")
        if not isinstance(variants, list) or not variants:
            problems.append(f"phrasebook.json: phrase {i}: 'ko' must be a string or a list")
            continue
        for ko in variants:
            if not isinstance(ko, str) or not HANGUL.search(ko):
                problems.append(f"phrasebook.json: phrase {i}: {ko!r} is not Korean")
                continue
            key = normalize_phrase(ko)
            if key in seen:
                problems.append(f"phrasebook.json: {ko!r} is the same message as {seen[key]!r}")
            seen[key] = ko
    return problems


def render_phrasebook(phrasebook: dict) -> str:
    """The exact text of extension/data/phrasebook.json (the phrases only, one per line)."""
    lines = [json.dumps({"ko": p["ko"], "en": p["en"]}, ensure_ascii=False) for p in phrasebook["phrases"]]
    return ('{\n "_comment": "Copied by scripts/build_menu_map.py from data/phrasebook.json. Do not edit.",\n'
            ' "phrases": [\n  ' + ",\n  ".join(lines) + "\n ]\n}\n")


def merge_glossary(glossary: dict, items: list[dict]) -> dict:
    """The hand-written terms, then every menu name_ko -> name_en (without its note) that the
    hand-written terms do not already cover and menu_skip does not list. Korean names with two different English names are
    left out (the translator decides there)."""
    terms = [{"ko": " ".join(t["ko"].split()), "en": t["en"].strip(), "from": "glossary"} for t in glossary["terms"]]
    known = {t["ko"] for t in terms} | {" ".join(k.split()) for k in glossary.get("menu_skip", [])}
    menu: dict[str, set[str]] = {}
    for item in items:
        ko = " ".join(html.unescape(item["name_ko"]).split())
        en = display_label_en(item["name_en"], None)
        if len(ko) < 2 or not HANGUL.search(ko) or not en or HANGUL.search(en) or ko in known:
            continue
        menu.setdefault(ko, set()).add(en)
    terms += [{"ko": ko, "en": next(iter(ens)), "from": "menu"} for ko, ens in sorted(menu.items()) if len(ens) == 1]
    return {"_comment": "Generated by scripts/build_menu_map.py from data/glossary.json and data/raw/*.json. Do not edit.",
            "terms": terms}


def render_glossary(merged: dict) -> str:
    """The exact text of extension/data/glossary.json (one term per line)."""
    lines = [json.dumps(t, ensure_ascii=False) for t in merged["terms"]]
    return ('{\n "_comment": ' + json.dumps(merged["_comment"], ensure_ascii=False)
            + ',\n "terms": [\n  ' + ",\n  ".join(lines) + "\n ]\n}\n")


def _depth(items: dict[str, dict], item_id: str) -> int:
    depth = 0
    while items[item_id]["parent_id"] is not None:
        item_id = items[item_id]["parent_id"]
        depth += 1
    return depth


def render(items: list[dict]) -> str:
    """The exact text of data/menu_map.json."""
    data = {"_comment": COMMENT, "version": 2, "items": items}
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def print_summary(summary: dict, wrote: bool) -> None:
    sites = ", ".join(f"{site} {n}" for site, n in summary["per_site"].items())
    linked = ", ".join(f"{n} {site}" for site, n in summary["linked"].items())
    no_en = ", ".join(f"{site} {n}" for site, n in summary["no_english_site_label"].items()) or "none"
    print(f"read {', '.join(summary['files'])}")
    print(f"items: {summary['items']} ({sites}; includes the added {ROOT_ID})")
    print(f"linked top-level items: {linked} "
          f"(portal -> {ROOT_ID}, " + ", ".join(f"{s} -> {e}" for s, e in ENTRY_POINTS.items()) + ")")
    print(f"deepest item: {summary['max_depth']} clicks below {ROOT_ID}")
    print(f"opens a new tab: {summary['opens_new_tab']}")
    print(f"no English site label (name_en_site null): {no_en}")
    print(f"no selector, found by text only: {len(summary['text_fallback_only'])}")
    if summary["html_entities"]:
        print(f"name_en_site with HTML entities (decoded when matching): {', '.join(summary['html_entities'])}")
    print("checks passed: fields, sites, unique ids, parents exist, no cycles, one root, cross-site links")
    if wrote:
        print(f"wrote {OUTPUT.relative_to(ROOT)}, {EXTENSION_COPY.relative_to(ROOT)}, {ANSWERS_COPY.relative_to(ROOT)}"
              f", {GLOSSARY_COPY.relative_to(ROOT)}, {PHRASEBOOK_COPY.relative_to(ROOT)} and {HINTS_COPY.relative_to(ROOT)}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="fail if menu_map.json is not up to date; write nothing")
    args = parser.parse_args(argv)
    try:
        items, summary = build()
    except MenuMapError as error:
        print(f"menu map NOT built, {len(error.problems)} problem(s):", file=sys.stderr)
        for problem in error.problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    text = render(items)
    answers = json.loads(ANSWERS.read_text(encoding="utf-8"))
    messages = json.loads(MESSAGES.read_text(encoding="utf-8"))
    problems = check_answers(answers, items, messages) + check_calendar(
        json.loads(CALENDAR_RULES.read_text(encoding="utf-8")), json.loads(CALENDAR.read_text(encoding="utf-8")), items, messages)
    glossary = json.loads(GLOSSARY.read_text(encoding="utf-8"))
    problems += check_glossary(glossary)
    hints = json.loads(HINTS.read_text(encoding="utf-8"))
    problems += check_hints(hints, items, json.loads(CALENDAR.read_text(encoding="utf-8")), messages)
    phrasebook = json.loads(PHRASEBOOK.read_text(encoding="utf-8"))
    problems += check_phrasebook(phrasebook)
    if problems:
        print(f"answers NOT built, {len(problems)} problem(s):", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    outputs = {OUTPUT: text, EXTENSION_COPY: text, ANSWERS_COPY: render_answers(answers),
               GLOSSARY_COPY: render_glossary(merge_glossary(glossary, items)),
               PHRASEBOOK_COPY: render_phrasebook(phrasebook), HINTS_COPY: render_hints(hints)}
    if args.check:
        stale = [p for p, want in outputs.items() if not p.exists() or p.read_text(encoding="utf-8") != want]
        print_summary(summary, wrote=False)
        for path in stale:
            print(f"OUT OF DATE: {path.relative_to(ROOT)} (run scripts/build_menu_map.py)", file=sys.stderr)
        return 1 if stale else 0
    for path, want in outputs.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(want, encoding="utf-8")
    print_summary(summary, wrote=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
