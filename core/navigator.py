"""The public functions: search, route, suggest, did_you_mean.

Rules every implementation must follow, so both servers return the same output:
  * Return only plain JSON-serialisable values (str, int, float, list, dict, None).
  * Be deterministic: same input and same data give the same output, in the same order.
  * Never do HTTP or socket work here. That is the servers' job.
  * Error convention, which the servers turn into HTTP status codes:
      ValueError  -> 400 Bad Request   (bad argument, e.g. k < 1 or an empty query)
      KeyError    -> 404 Not Found     (unknown menu item id)
      NotImplementedError -> 501       (only while something is still a stub)

The indexes are built once, on first use, and cached. Call ``reset_caches()``
after changing the menu map at runtime (tests use it too).

Settings (environment variables):
  SEJONG_SEMANTIC_WEIGHT  w in the hybrid score, default 0.5 (0 = lexical only)
  SEJONG_CACHE_DIR        where item vectors are cached, default <project>/.cache/embeddings
"""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from core import ranking
from core.data import load_menu_items
from core.models import MenuItem
from index.edit_distance import levenshtein, similarity
from index.graph import bfs_path, build_graph
from index.synonyms import SynonymGraph, load_groups
from index.text import clean, normalize
from index.topk import top_k
from index.trie import Trie
from ml.embedder import Embedder
from ml.vector_index import VectorIndex

SUGGEST_LIMIT = 10
MAX_K = 50             # search() returns at most this many results
MIN_SIMILARITY = 0.6   # fuzzy matches below this count as no match
SYNONYM_FACTOR = 0.9   # a synonym's match counts × 0.9 per BFS step (data/synonyms.json)
MIN_EXACT_LEN = 2      # shorter normalized terms are ignored for exact matching
MIN_FUZZY_LEN = 3      # shorter normalized terms are never matched fuzzily
MIN_CORRECT_LEN = 5    # did_you_mean() leaves shorter words alone ("show", "the"; "성적" is 6 jamo)
MIN_PINNED_SCORE = 0.0001  # the calendar card's page, pinned first, when no other result matched

# The absolute relevance gate (_is_relevant). The semantic part is min-max scaled per query,
# so on its own the best item always looks like a match ("pizza near me" → some page).
# search() returns [] unless one of these holds:
#   * the calendar card answers the question
#   * some item's lexical or synonym score is at least MIN_LEXICAL
#   * the best item's RAW cosine (before scaling) is at least MIN_RELEVANCE[model]
# Both numbers come from eval/relevance.py (30 real Sejong questions in English, Korean and
# Uzbek with typos, 30 unrelated ones), measured 2026-12-02:
#   MIN_LEXICAL 0.35: unrelated queries reach up to 0.32 by weak fuzzy hits ("cook" ~ "books",
#     "review" ~ "reviews"); the real queries that need lexical evidence start at 0.67 (gardes,
#     grdaes). Known leak: "futbol natijalari" 0.63 ("natijalari" ~ "baholash natijalari").
#   MIN_RELEVANCE, intfloat/multilingual-e5-small (the default model) 0.8212: halfway between
#     0.8169 (car insurance quote: the highest unrelated cosine without a lexical match, apart
#     from the leak below) and 0.8255 (how do I renew a libary book: the lowest real query
#     that only the cosine keeps). Known leak: "how to cook rice" 0.8276. The groups overlap
#     on cosine alone (lowest real 0.8021, highest unrelated 0.8276): the lexical floor and
#     the calendar card keep the real queries below 0.8212.
#   models/e5-small-sejong (fine-tuned): no gate. Its groups do not separate: the lowest real
#     query that needs the cosine is 0.2660 (reserve a quiet place to study), the highest
#     unrelated 0.3138 (weather tomorrow), with 8 more unrelated in between.
#   A model with no entry here (the tests' FakeEmbedder, a new model) is not gated by cosine.
# Keys are the model's last path part, so a local copy of the same model matches too.
MIN_LEXICAL = 0.35
MIN_RELEVANCE: dict[str, float] = {"multilingual-e5-small": 0.8212}
SEMANTIC_WEIGHT = float(os.environ.get("SEJONG_SEMANTIC_WEIGHT", "0.5"))
DEFAULT_CACHE_DIR = Path(os.environ.get(
    "SEJONG_CACHE_DIR", Path(__file__).resolve().parent.parent / ".cache" / "embeddings"))

# Which embedder the semantic part uses. None = the real model (ml.embedder.Embedder).
# Tests swap in ml.fake_embedder.FakeEmbedder with use_embedder().
_embedder = None
_cache_dir: Path | None = DEFAULT_CACHE_DIR


# ---------------------------------------------------------------- cached indexes

@lru_cache(maxsize=1)
def _graph() -> dict[str, list[str]]:
    return build_graph(load_menu_items().values())


@lru_cache(maxsize=1)
def _info() -> dict[str, ranking.ItemInfo]:
    return ranking.classify(load_menu_items())


def _item_dict(item: MenuItem) -> dict:
    """What servers send for one item: its fields + label_en (the English label to display),
    kind ("page"|"folder"|"entry") and entry_for."""
    info = _info()[item.id]
    return {**item.to_dict(), "label_en": item.label_en, "kind": info.kind, "entry_for": info.entry_for}


@lru_cache(maxsize=1)
def _trie() -> Trie:
    trie = Trie()
    items = sorted(load_menu_items().values(), key=lambda i: i.id)
    for item in items:  # names first, so a name wins over an identical keyword
        for name in item.names():  # name_ko, name_en and the site's own English label
            trie.insert(name)
    for item in items:
        for keyword in item.keywords:
            trie.insert(keyword)
    return trie


@lru_cache(maxsize=1)
def _search_terms() -> list[tuple[MenuItem, list[str]]]:
    """[(item, [normalized terms])], sorted by id. Ties in search are broken by this order."""
    result = []
    for item in sorted(load_menu_items().values(), key=lambda i: i.id):
        terms = [normalize(t) for t in item.search_terms()]
        result.append((item, [t for t in terms if t]))
    return result


@lru_cache(maxsize=1)
def _synonyms() -> SynonymGraph:
    return SynonymGraph(load_groups())


@lru_cache(maxsize=1)
def _items_with_word() -> dict[str, list[str]]:
    """{synonym word: [ids of items with a name or keyword containing it as whole words]}.

    Lets _synonym_scores() rescore only the items a synonym can match, not all of them.
    Built once: O(V × T), V = synonym words, T = all item terms.
    """
    graph = _synonyms()
    index: dict[str, list[str]] = {}
    for item, terms in _search_terms():
        padded = [f" {t} " for t in terms]
        for word in graph.terms_in(" ".join(terms)):
            if any(f" {word} " in p for p in padded):
                index.setdefault(word, []).append(item.id)
    return index


@lru_cache(maxsize=1)
def _vector_index() -> VectorIndex:
    index = VectorIndex(embedder(), cache_dir=_cache_dir)
    index.build(sorted(load_menu_items().values(), key=lambda i: i.id))
    return index


@lru_cache(maxsize=1)
def _vocabulary() -> tuple[frozenset[str], dict[str, str], dict[int, list[str]]]:
    """What did_you_mean() compares against, built once:
      * every whole normalized term (menu names + keywords, calendar titles + keywords, the
        words in data/synonyms.json), to spot an exact match;
      * {normalized word: readable word} for every word of those terms and of the calendar's
        question words ("when", "qachon", "qishki", "언제": data/calendar_rules.json), so a
        correctly typed question word is never "corrected". The first spelling seen is kept;
      * the same words grouped by length, so a typo is only compared with words of a similar length.
    """
    from core import calendar  # here, not at the top: core.calendar imports this module
    texts = [t for item, _ in _search_terms() for t in item.search_terms()]
    texts += [t for row in calendar.load_rows() for t in row.terms()]
    texts += [w for group in load_groups() for w in group]  # synonyms find pages too ("marks", "webmail")
    question_words = calendar.question_words()
    terms: set[str] = set()
    readable: dict[str, str] = {}
    for text in [*texts, *question_words]:
        shown = clean(text)
        if text not in question_words:
            terms.add(normalize(text))
        for word in shown.split():
            readable.setdefault(normalize(word), word)
    by_length: dict[int, list[str]] = {}
    for word in sorted(readable):
        by_length.setdefault(len(word), []).append(word)
    return frozenset(terms), readable, by_length


# Other modules' caches that depend on the embedder or the data (core/calendar.py adds its own).
_extra_caches: list = []


def embedder():
    """The embedder search uses (the real model unless a test swapped it)."""
    return _embedder or Embedder()


def cache_dir() -> Path | None:
    return _cache_dir


def use_embedder(embedder, cache_dir: Path | None = None) -> None:
    """Switch the embedder used by search() (and the calendar lookup). None goes back to the real
    model with the default disk cache. A custom embedder gets ``cache_dir`` (None = no disk cache)."""
    global _embedder, _cache_dir
    _embedder = embedder
    _cache_dir = DEFAULT_CACHE_DIR if embedder is None else cache_dir
    _vector_index.cache_clear()
    for cached in _extra_caches:
        cached.cache_clear()


def reset_caches() -> None:
    """Forget the loaded menu map and every index built from it."""
    for cached in (load_menu_items, _graph, _info, _trie, _search_terms, _vocabulary, _synonyms, _items_with_word,
                   _vector_index, *_extra_caches):
        cached.cache_clear()


# ---------------------------------------------------------------- lexical scoring

def _term_score(term: str, query: str, query_tokens: list[str]) -> float:
    """How well one normalized term matches the normalized query, in [0, 1].

    The score is "how much of the query this term explains":
      * Exact: the term appears in the query starting at a word boundary
        ("my grades" in "where are my grades"; "baholarim" in "baholarimni").
        Score = len(term) / len(query).
      * Fuzzy: compare the term with every run of n and n+1 neighbouring query
        words (n = words in the term; n+1 covers spacing differences like
        "성적 조회" vs "성적조회"). If similarity >= MIN_SIMILARITY:
        score = similarity * len(window) / len(query).
    The larger of the two scores is returned.
    """
    best = 0.0
    if len(term) >= MIN_EXACT_LEN and (" " + term) in (" " + query):
        best = min(1.0, len(term) / len(query))

    if len(term) >= MIN_FUZZY_LEN:
        n = term.count(" ") + 1
        for size in sorted({min(n, len(query_tokens)), min(n + 1, len(query_tokens))}):
            for start in range(len(query_tokens) - size + 1):
                window = " ".join(query_tokens[start:start + size])
                sim = similarity(term, window)
                if sim >= MIN_SIMILARITY:
                    best = max(best, sim * min(1.0, len(window) / len(query)))
    return best


def contained_score(query: str, term: str) -> float:
    """The (normalized) query as whole words INSIDE a longer term: "tuition" in "tuition bill".
    Score = len(query) / len(term), so a short query inside a long name counts little."""
    return len(query) / len(term) if len(query) >= 4 and len(term) > len(query) and f" {query} " in f" {term} " else 0.0


def _lexical_scores(normalized_query: str) -> dict[str, float]:
    """{item_id: best score over the item's names and keywords}, in [0, 1]: a term in the query
    (_term_score), or the query inside a term (contained_score)."""
    tokens = normalized_query.split()
    return {
        item.id: max((max(_term_score(t, normalized_query, tokens), contained_score(normalized_query, t))
                      for t in terms), default=0.0)
        for item, terms in _search_terms()
    }


def _lexical_and_synonym_scores(normalized_query: str) -> dict[str, float]:
    """{item_id: score} for every item: the lexical score, or a synonym's where that is higher."""
    lexical = _lexical_scores(normalized_query)
    for item_id, score in _synonym_scores(normalized_query).items():
        if score > lexical[item_id]:
            lexical[item_id] = score
    return lexical


def _exact_score(term: str, query: str) -> float:
    """The exact part of _term_score: the term in the query at a word boundary, len(term) / len(query)."""
    if len(term) >= MIN_EXACT_LEN and (" " + term) in (" " + query):
        return min(1.0, len(term) / len(query))
    return 0.0


def _synonym_scores(normalized_query: str) -> dict[str, float]:
    """{item_id: score} from synonyms of the query's words: "gpa" also finds items about "grades".

    For each synonym-graph word in the query (index/synonyms.py, whole words), BFS gives every
    connected word and its distance d. An item term that contains a synonym is translated back
    into the user's word ("tuition bill" -> "kontrakt bill" for the query "kontrakt bill") and
    scored against the ORIGINAL query like an exact match in normal search (_exact_score, or the
    query inside the term), × SYNONYM_FACTOR ** d (0.9 for a direct synonym, 0.81 for a synonym
    of a synonym). No fuzzy matching here: a translated term is already a guess, and a fuzzy
    match on top of it ("baholarim tarixi" ~ "baholarim qayerda") would be a guess of a guess. Translating the item term, not the query,
    keeps the "how much of the query does this explain" ratio about the user's own word, so a
    short synonym ("gpa") counts as much as the long word it stands for ("baholarim").
    Only items that contain the synonym are looked at (_items_with_word), so this stays fast.
    """
    graph = _synonyms()
    by_word = _items_with_word()
    terms_of = {item.id: terms for item, terms in _search_terms()}
    best: dict[str, float] = {}
    for word in graph.terms_in(normalized_query):
        for synonym, steps in graph.expand_with_steps(word)[1:]:  # [0] is the word itself
            factor = SYNONYM_FACTOR ** steps
            for item_id in by_word.get(synonym, ()):
                for term in terms_of[item_id]:
                    padded = f" {term} "
                    if f" {synonym} " not in padded:
                        continue
                    translated = padded.replace(f" {synonym} ", f" {word} ", 1).strip()
                    score = factor * max(_exact_score(translated, normalized_query),
                                         contained_score(normalized_query, translated))
                    if score > best.get(item_id, 0.0):
                        best[item_id] = score
    return best


def _semantic_scores(query: str) -> dict[str, float]:
    """{item_id: cosine similarity}, min-max scaled to [0, 1] within this query.

    Why scale: e5 cosines bunch up (about 0.80-0.89 for every item), while
    lexical scores use the whole 0-1 range. After scaling, the best item for
    this query gets 1 and the worst gets 0, so ``w`` really sets the balance.
    If every cosine is equal, the semantic part carries no information: all 0.
    """
    return _scaled(_vector_index().scores(query))


def _scaled(raw: dict[str, float]) -> dict[str, float]:
    """Min-max scale raw cosines to [0, 1] (see _semantic_scores)."""
    if not raw:
        return {}
    low, high = min(raw.values()), max(raw.values())
    if high - low < 1e-9:
        return {item_id: 0.0 for item_id in raw}
    return {item_id: (s - low) / (high - low) for item_id, s in raw.items()}


# ---------------------------------------------------------------- public API

def search(query: str, k: int) -> list[dict]:
    """Find the k menu items that best match a free-text query.

    The query can be in Uzbek, English or Korean, and may have typos:
    "where are my grades?", "baholarim qayerda?", "성적 조회", "grdaes".

    Hybrid search:
      final = w × semantic + (1 − w) × lexical,   w = SEMANTIC_WEIGHT (default 0.5)
      * lexical: edit-distance matching against names and keywords (_term_score), or against a
        synonym of a query word, × 0.9 per BFS step (_synonym_scores, data/synonyms.json)
      * semantic: embedding cosine, min-max scaled per query (_semantic_scores)
    When the academic-calendar card answers the question, its page comes first
    (_calendar_page_first). Then core/ranking.py turns word matches into intent (see its docstring):
      * a hit on an item inside an external system (libseat) counts for the link that opens it
      * final = text score × prior: page 1.0 > folder 0.8 > entry link 0.7, and × 0.7 for the
        Sejong Language Institute's menus unless the query asks for them
    The best k items are picked with a heap (index/topk.py). Items scoring 0 are dropped.

    Args:
        query: User text. It must not be empty after normalizing.
        k: Maximum number of results, 1 <= k <= MAX_K (50).

    Returns:
        Up to k dicts, best first. Each has every MenuItem field, ``"kind"``,
        ``"entry_for"`` and ``"score": float`` in [0, 1] (higher is better, rounded to 4 decimals).
        Ties are broken by id. [] when nothing on a Sejong site is about the query (the
        relevance gate, _is_relevant: no calendar card, no lexical or synonym score of at least
        MIN_LEXICAL, and the best raw cosine under MIN_RELEVANCE), e.g. "pizza near me".

    Raises:
        ValueError: if the query is empty or k is outside 1..MAX_K.
    """
    return search_with_weight(query, k, SEMANTIC_WEIGHT)


def search_with_weight(query: str, k: int, weight: float) -> list[dict]:
    """search() with an explicit w: 0 = lexical only, 1 = semantic only. Used by eval/."""
    if not 1 <= k <= MAX_K:
        raise ValueError(f"k must be between 1 and {MAX_K}")
    if not 0.0 <= weight <= 1.0:
        raise ValueError("weight must be in [0, 1]")
    q = normalize(query)
    if not q:
        raise ValueError("query must not be empty")

    from core import calendar  # here, not at the top: core.calendar imports this module
    lexical = _lexical_and_synonym_scores(q)
    raw = _vector_index().scores(query.strip()) if weight > 0 else {}
    card = calendar.answer(query, weight=weight)
    if not _is_relevant(raw, lexical, card):
        return []  # nothing on a Sejong site is about this ("pizza near me")
    semantic = _scaled(raw)

    text_scores = []
    for item, _ in _search_terms():
        score = weight * semantic.get(item.id, 0.0) + (1 - weight) * lexical[item.id]
        if score > 0:
            text_scores.append((score, item.id))
    info = _info()
    items = load_menu_items()
    finals = {}
    for item_id, score in ranking.fold(text_scores, info).items():
        final = round(score * ranking.prior(info[item_id], q), 4)
        if final > 0:
            finals[item_id] = final
    finals = ranking.below_own_pages(finals, lexical, info, items)
    finals = _demote_for_breaks(finals, q)
    scored = [(final, items[item_id]) for item_id, final in sorted(finals.items()) if final > 0]  # by id: ties go to the smaller id

    results = [{**_item_dict(item), "score": score} for score, item in top_k(scored, k)]
    return _calendar_page_first(results, card, k, finals)


def min_relevance() -> float | None:
    """MIN_RELEVANCE for the embedder search uses now, or None (not calibrated: no cosine gate)."""
    return MIN_RELEVANCE.get(Path(str(_vector_index().embedder.model_name)).name)


def _is_relevant(raw: dict[str, float], lexical: dict[str, float], card: dict | None) -> bool:
    """The absolute relevance gate (see MIN_RELEVANCE): is anything on a Sejong site about this
    query? Yes when the calendar card answers it, a lexical or synonym score reaches MIN_LEXICAL,
    or the best RAW cosine reaches the model's MIN_RELEVANCE. An uncalibrated model is not
    gated by cosine. With w = 0 there is no cosine: lexical evidence or the card decide."""
    if card is not None or max(lexical.values(), default=0.0) >= MIN_LEXICAL:
        return True
    if not raw:
        return False
    threshold = min_relevance()
    return threshold is None or max(raw.values()) >= threshold


def _calendar_page_first(results: list[dict], card: dict | None, k: int, finals: dict[str, float]) -> list[dict]:
    """When the calendar card answers the question (core/calendar.py), the page its last button
    opens comes first: the row's related page (수강신청, 등록이력조회/고지서출력, ...) if it has one,
    else 학사일정조회 ("Show me where"). Its score becomes the top score; the rest keep their order
    (the last one drops out if the list was full; if nothing else matched it scores
    MIN_PINNED_SCORE). /search has no "today": the server's date
    picks the card's first row, which only decides which related page."""
    if not card or not card["buttons"]:
        return results
    page = card["buttons"][-1]["item"]
    rest = [r for r in results if r["id"] != page]
    top = max([finals.get(page, 0.0)] + [r["score"] for r in results])
    # at least MIN_PINNED_SCORE: scores stay in (0, 1] even when nothing else matched
    pinned = {**_item_dict(load_menu_items()[page]), "score": max(round(top, 4), MIN_PINNED_SCORE)}
    return [pinned] + rest[:k - 1]


def _demote_for_breaks(finals: dict[str, float], normalized_query: str) -> dict[str, float]:
    """A break / holiday question ("winter break", "qishki ta'til") is not about the seasonal
    semester (계절학기, "winter session"): those items × factor, unless the query says session,
    course, 계절학기 or 수강 (data/calendar_rules.json break_menu_demote; core/calendar.py)."""
    from core import calendar  # here, not at the top: core.calendar imports this module
    rule = calendar.load_rules()["break_menu_demote"]
    if not calendar.is_break_question(normalized_query) or calendar.mentions(normalized_query, rule["unless"]):
        return finals
    items = load_menu_items()
    hit = lambda item_id: any(w in items[item_id].name_ko for w in rule["name_words"])
    return {i: (round(s * rule["factor"], 4) if hit(i) else s) for i, s in finals.items()}


def _max_typos(length: int) -> int:
    """How many edits a word of this (normalized) length may be off and still be corrected:
    1 up to 5 characters, 2 up to 9, then 3. That is at most about a third of the word, so
    "gardes" -> "grades" (2 of 6) is fixed but a different word of the same length is not."""
    if length <= 5:
        return 1
    return 2 if length <= 9 else 3


def _closest_word(word: str) -> str | None:
    """The known word nearest to ``word`` by edit distance, if it is within _max_typos(len(word)).

    Only words whose length differs by at most the allowed number of edits are compared: the
    distance is never smaller than the length difference, so the others cannot qualify.
    Ties: the smaller distance wins, then the word whose length is closer, then alphabetical,
    so the answer never changes between runs.
    Time O(W * L^2) in the worst case, W = candidate words, L = word length.
    """
    _, _, by_length = _vocabulary()
    limit = _max_typos(len(word))
    best: tuple[int, int, str] | None = None
    for length in range(len(word) - limit, len(word) + limit + 1):
        for candidate in by_length.get(length, ()):
            distance = levenshtein(word, candidate)
            if distance > limit:
                continue
            rank = (distance, abs(length - len(word)), candidate)
            if best is None or rank < best:
                best = rank
    return best[2] if best else None


def did_you_mean(query: str) -> str | None:
    """A corrected query when the user probably made a typo: "gardes" -> "grades",
    "my gardes" -> "my grades", "성젹" -> "성적". None when there is nothing to correct.

    How it works:
      1. The whole normalized query is a menu name or keyword: an exact match, None.
      2. Each word of the query that is NOT a known word (any word of any name or keyword)
         and has at least MIN_CORRECT_LEN characters is replaced by the closest known word
         (_closest_word), compared with index/edit_distance.levenshtein. Korean is compared
         as jamo (index/text.py), so one wrong vowel in a syllable is one edit.
      3. Nothing replaced: None. Otherwise the query with the replaced words, in readable form.

    Threshold (_max_typos): 1 edit for words up to 5 characters, 2 up to 9, 3 beyond. A real
    typo is one or two key mistakes; allowing more turns short words into unrelated words.
    Words under MIN_CORRECT_LEN (5) characters are never changed for the same reason: one edit
    is too much of a 4-letter word ("show" would become "how").

    Time O(T * W * L^2): T query words, W known words of a similar length, L word length.
    With about 1,600 known words this takes a few milliseconds.

    Raises:
        ValueError: if the query is empty after normalizing.
    """
    q = normalize(query)
    if not q:
        raise ValueError("query must not be empty")
    terms, readable, _ = _vocabulary()
    if q in terms:
        return None
    shown_words = clean(query).split()
    out, changed = [], False
    for word, shown in zip(q.split(), shown_words):
        if word in readable or len(word) < MIN_CORRECT_LEN or word.isdigit():
            out.append(shown)
            continue
        fix = _closest_word(word)
        if fix is None:
            out.append(shown)
        else:
            out.append(readable[fix])
            changed = True
    return " ".join(out) if changed else None


def route(from_id: str, to_id: str) -> list[dict]:
    """Return the click path from one menu item to another, as full menu items.

    The menu map is treated as an undirected graph: each parent_id link is an
    edge. The path is found with BFS, so it has the fewest clicks.
    Usually from_id is the page the student is on now (or "portal.root").
    The extension uses the items directly: names for the breadcrumbs, and
    selector_desktop / selector_mobile / names to find each step on the page.
    Every SJPT item hangs under portal.sjpt (scripts/build_menu_map.py), so a
    route from the portal into SJPT always goes through it.

    Example:
        [step["id"] for step in route("portal.root", "sjpt.current_semester_grades")]
        -> ["portal.root", "portal.info_system", "portal.integrated_info", "portal.sjpt",
            "sjpt.self_stud", "sjpt.class_grade", "sjpt.grades_course_evaluation",
            "sjpt.current_semester_grades"]

    Returns:
        One dict per step, from from_id to to_id (both included), in click
        order. Each dict has every MenuItem field, "kind" and "entry_for" (the same
        fields as a search result, without "score"). [item] if from_id == to_id. [] if no path exists.

    Raises:
        KeyError: if either id is not in the menu map.
    """
    items = load_menu_items()
    return [_item_dict(items[item_id]) for item_id in bfs_path(_graph(), from_id, to_id)]


def suggest(prefix: str) -> list[str]:
    """Autocomplete: return menu names and keywords that start with the prefix.

    Matches name_ko, name_en, the site's English label and keywords with a trie. Matching ignores case
    and punctuation, and Korean matches at jamo level, so "ㅈㅏㅇ" or "장ㅎ"
    finds "장학금".

    Returns:
        At most 10 strings (original spelling), shortest completion first, then
        alphabetical. [] for an empty prefix or no match.
    """
    return _trie().starts_with(prefix, SUGGEST_LIMIT)
