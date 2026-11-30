"""Pick the k best results with a min-heap (index/heap.py)."""
from __future__ import annotations

from typing import Iterable, TypeVar

from index.heap import MinHeap

T = TypeVar("T")


def top_k(scored: Iterable[tuple[float, T]], k: int) -> list[tuple[float, T]]:
    """Return the k pairs with the highest score, best first.

    How it works: keep a min-heap of at most k entries, so the worst kept entry
    is always at heap[0]. For each new pair:
      * if the heap has fewer than k entries, push it;
      * else, if the new pair beats heap[0], replace heap[0] with it (MinHeap.replace).
    Time O(n log k), memory O(k). That is better than sorting everything,
    O(n log n), when k is much smaller than n.

    Ties: when two scores are equal, the pair that came first in the input wins.
    Heap entries are (score, -position, item). Among equal scores, the later
    pair has the smaller -position, so it sits at heap[0] and is dropped first.
    Because positions are unique, the items themselves are never compared.

    Args:
        scored: (score, item) pairs, in any order.
        k: How many to keep. k <= 0 returns [].
    """
    if k <= 0:
        return []
    heap: MinHeap[tuple[float, int, T]] = MinHeap(key=_rank)
    for position, (score, item) in enumerate(scored):
        entry = (score, -position, item)
        if len(heap) < k:
            heap.push(entry)
        elif _rank(entry) > _rank(heap.peek()):
            heap.replace(entry)
    # Pop worst-first (O(k log k)), then reverse: best first, earlier input first on ties.
    ordered = [heap.pop() for _ in range(len(heap))]
    ordered.reverse()
    return [(score, item) for score, _, item in ordered]


def _rank(entry: tuple[float, int, object]) -> tuple[float, int]:
    """Heap key: (score, -position). The item is left out, so it is never compared."""
    return entry[0], entry[1]
