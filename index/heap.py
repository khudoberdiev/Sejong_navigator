"""A binary min-heap written by hand, on a plain Python list.

Layout: the heap is a complete binary tree stored level by level in ``self._data``.
For the entry at index i:
    parent      = (i - 1) // 2
    left child  = 2 * i + 1
    right child = 2 * i + 2
Heap rule: every entry's key is <= the keys of its children, so the smallest
entry is always at index 0.

    push     append at the end, then _sift_up      O(log n)
    pop      move the last entry to the top, then _sift_down   O(log n)
    peek     read index 0                          O(1)
    replace  overwrite the top, then _sift_down    O(log n)  (one sift instead of two)
Memory: O(n), one list slot per entry.

Entries are compared by ``key(entry)`` (default: the entry itself), so the
entries themselves never need to be comparable. index/topk.py uses this to keep
(score, position, item) entries without ever comparing the items.
"""
from __future__ import annotations

from typing import Any, Callable, Generic, Iterable, TypeVar

T = TypeVar("T")


class MinHeap(Generic[T]):
    """Min-heap of entries, ordered by ``key(entry)``. The smallest key comes out first.

    Equal keys come out in no particular order; give a key that includes a
    tie-breaker (e.g. the input position) when the order of ties matters.
    """

    __slots__ = ("_data", "_key")

    def __init__(self, items: Iterable[T] = (), key: Callable[[T], Any] | None = None) -> None:
        """Create a heap, optionally filled with ``items`` (pushed one by one: O(n log n))."""
        self._data: list[T] = []
        self._key: Callable[[T], Any] = key if key is not None else _identity
        for item in items:
            self.push(item)

    def __len__(self) -> int:
        """Number of entries. O(1)."""
        return len(self._data)

    def __bool__(self) -> bool:
        return bool(self._data)

    def push(self, item: T) -> None:
        """Add an entry: put it in the next free leaf and sift it up. O(log n)."""
        self._data.append(item)
        self._sift_up(len(self._data) - 1)

    def peek(self) -> T:
        """Return the smallest entry without removing it. O(1).

        Raises:
            IndexError: if the heap is empty.
        """
        if not self._data:
            raise IndexError("peek from an empty heap")
        return self._data[0]

    def pop(self) -> T:
        """Remove and return the smallest entry. O(log n).

        The last leaf moves to the root (so the tree stays complete), then sinks
        down to where it belongs.

        Raises:
            IndexError: if the heap is empty.
        """
        if not self._data:
            raise IndexError("pop from an empty heap")
        last = self._data.pop()
        if not self._data:
            return last
        top = self._data[0]
        self._data[0] = last
        self._sift_down(0)
        return top

    def replace(self, item: T) -> T:
        """Pop the smallest entry and push ``item`` in one step; return the popped entry. O(log n).

        Faster than pop() + push(): the new entry goes straight into the root and
        sifts down once. It pops BEFORE pushing, so the returned entry is the old
        top even when ``item`` is smaller than it.

        Raises:
            IndexError: if the heap is empty.
        """
        if not self._data:
            raise IndexError("replace on an empty heap")
        top = self._data[0]
        self._data[0] = item
        self._sift_down(0)
        return top

    def to_list(self) -> list[T]:
        """A copy of the entries in heap (storage) order, NOT sorted. O(n)."""
        return list(self._data)

    # ---------------------------------------------------------------- internals

    def _sift_up(self, index: int) -> None:
        """Move the entry at ``index`` up while it is smaller than its parent.

        Each step goes one level up, and the tree has about log2(n) levels: O(log n).
        """
        data, key = self._data, self._key
        item = data[index]
        item_key = key(item)
        while index > 0:
            parent = (index - 1) // 2
            if item_key < key(data[parent]):
                data[index] = data[parent]  # pull the parent down; place item once at the end
                index = parent
            else:
                break
        data[index] = item

    def _sift_down(self, index: int) -> None:
        """Move the entry at ``index`` down while a child is smaller, swapping with
        the SMALLER child so the heap rule holds for both subtrees. O(log n)."""
        data, key = self._data, self._key
        size = len(data)
        item = data[index]
        item_key = key(item)
        while True:
            child = 2 * index + 1
            if child >= size:
                break
            right = child + 1
            if right < size and key(data[right]) < key(data[child]):
                child = right
            if key(data[child]) < item_key:
                data[index] = data[child]
                index = child
            else:
                break
        data[index] = item


def _identity(item: Any) -> Any:
    return item
