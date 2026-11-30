"""Synonym graph and BFS expansion: "GPA", "marks", "성적" and "grades" all find the Grades page.

data/synonyms.json holds groups of words that mean the same thing. Every word becomes a node,
and every two words of the same group are joined by an edge (both ways). A word that appears
in two groups joins those groups, so BFS from "gpa" reaches "grades" (1 step, same group) and
then "marks" (2 steps, through "grades"). That is "synonyms of synonyms".

All words are stored normalized (index/text.py), so matching ignores case and punctuation, and
Korean is compared as jamo, like the rest of search.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable

from index.text import normalize

DEFAULT_PATH = Path(__file__).resolve().parent.parent / "data" / "synonyms.json"


class SynonymGraph:
    """An undirected graph {word: [neighbour words]} built from synonym groups."""

    def __init__(self, groups: Iterable[Iterable[str]]) -> None:
        """Link every two words of each group. A group of g words adds g * (g - 1) directed edges,
        so building takes O(sum of g^2) time; neighbour lists are sorted so BFS order never
        changes between runs. Empty words (only punctuation) are skipped."""
        links: dict[str, set[str]] = {}
        for group in groups:
            words = []
            for word in group:
                key = normalize(word)
                if key and key not in words:
                    words.append(key)
            for word in words:
                links.setdefault(word, set()).update(w for w in words if w != word)
        self._adjacency: dict[str, list[str]] = {word: sorted(others) for word, others in links.items()}

    def __contains__(self, word: str) -> bool:
        return normalize(word) in self._adjacency

    def __len__(self) -> int:
        """Number of words (nodes)."""
        return len(self._adjacency)

    def neighbours(self, word: str) -> list[str]:
        """The words in the same group(s) as ``word`` (1 step away). [] for an unknown word."""
        return list(self._adjacency.get(normalize(word), []))

    def expand_with_steps(self, term: str) -> list[tuple[str, int]]:
        """Every word connected to ``term``, with how many steps away it is, found with BFS.

        BFS visits words in order of distance: first the term itself (0 steps), then its group
        (1 step), then the groups those words also belong to (2 steps), and so on. The ``seen``
        set marks a word the first time it is reached, so each word is queued once and a cycle
        (a -> b -> c -> a) can never loop forever. The queue is a plain list with a read index
        (``head``), so taking the next word is O(1) without removing anything from the list.
        Time O(V + E) for the connected part of the graph, memory O(V).

        An unknown word returns only itself: [(normalized term, 0)]. An empty term returns [].
        """
        start = normalize(term)
        if not start:
            return []
        if start not in self._adjacency:
            return [(start, 0)]
        steps = {start: 0}
        queue = [start]
        head = 0
        while head < len(queue):
            word = queue[head]
            head += 1
            for neighbour in self._adjacency[word]:
                if neighbour not in steps:
                    steps[neighbour] = steps[word] + 1
                    queue.append(neighbour)
        return [(word, steps[word]) for word in queue]

    def expand(self, term: str) -> list[str]:
        """Every word connected to ``term`` (itself first, then by distance), via BFS.

            graph.expand("GPA") -> ["gpa", "grade point average", "grades", ..., "marks", ...]
        """
        return [word for word, _ in self.expand_with_steps(term)]

    def terms_in(self, normalized_text: str) -> list[str]:
        """The graph's words that appear in the (already normalized) text as whole words, sorted.

        Whole words only, so "grade" is not found inside "grades". O(V * len(text)).
        """
        padded = f" {normalized_text} "
        return sorted(word for word in self._adjacency if f" {word} " in padded)


def load_groups(path: Path | str = DEFAULT_PATH) -> list[list[str]]:
    """Read data/synonyms.json: {"groups": [[word, ...], ...]}.

    Raises:
        ValueError: if a group is not a list of at least two non-empty strings.
    """
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    groups = data.get("groups")
    if not isinstance(groups, list):
        raise ValueError("synonyms.json: 'groups' must be a list")
    for i, group in enumerate(groups):
        if not (isinstance(group, list) and len(group) >= 2
                and all(isinstance(w, str) and w.strip() for w in group)):
            raise ValueError(f"synonyms.json: group {i} must be a list of at least two words")
    return groups
