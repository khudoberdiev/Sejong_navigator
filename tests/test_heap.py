import random

import pytest

from index.heap import MinHeap


def drain(heap):
    return [heap.pop() for _ in range(len(heap))]


def test_push_pop_order():
    heap = MinHeap()
    for x in [5, 3, 8, 1, 9, 2]:
        heap.push(x)
    assert drain(heap) == [1, 2, 3, 5, 8, 9]
    assert len(heap) == 0


def test_peek_returns_smallest_without_removing():
    heap = MinHeap([4, 2, 7])
    assert heap.peek() == 2
    assert len(heap) == 3
    assert heap.peek() == 2


def test_replace_pops_then_pushes():
    heap = MinHeap([3, 5, 7])
    assert heap.replace(6) == 3  # the old top comes out
    assert drain(heap) == [5, 6, 7]


def test_replace_with_smaller_item_still_returns_old_top():
    heap = MinHeap([3, 5])
    assert heap.replace(1) == 3
    assert drain(heap) == [1, 5]


def test_empty_heap():
    heap = MinHeap()
    assert len(heap) == 0
    assert not heap
    for operation in (heap.pop, heap.peek, lambda: heap.replace(1)):
        with pytest.raises(IndexError):
            operation()


def test_single_item():
    heap = MinHeap()
    heap.push(42)
    assert heap.peek() == 42
    assert heap.pop() == 42
    assert len(heap) == 0


def test_duplicates():
    heap = MinHeap([2, 1, 2, 1, 2])
    assert drain(heap) == [1, 1, 2, 2, 2]


def test_key_function_and_items_never_compared():
    # dicts cannot be compared with <; the key decides the order
    heap = MinHeap(key=lambda d: d["date"])
    for d in [{"date": "2026-03-02"}, {"date": "2025-12-01"}, {"date": "2026-01-05"}]:
        heap.push(d)
    assert [d["date"] for d in drain(heap)] == ["2025-12-01", "2026-01-05", "2026-03-02"]


def test_1000_random_numbers_match_sorted():
    rng = random.Random(42)
    numbers = [rng.randint(-500, 500) for _ in range(1000)]
    heap = MinHeap()
    for x in numbers:
        heap.push(x)
    assert drain(heap) == sorted(numbers)


def test_random_mix_of_operations_matches_a_sorted_list():
    rng = random.Random(7)
    heap, model = MinHeap(), []
    for _ in range(2000):
        op = rng.choice(["push", "push", "pop", "replace", "peek"])
        if op == "push" or not model:
            x = rng.randint(0, 100)
            heap.push(x)
            model.append(x)
        elif op == "pop":
            model.sort()
            assert heap.pop() == model.pop(0)
        elif op == "replace":
            x = rng.randint(0, 100)
            model.sort()
            assert heap.replace(x) == model.pop(0)
            model.append(x)
        else:
            assert heap.peek() == min(model)
        assert len(heap) == len(model)


def test_heapq_is_gone_from_the_project():
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    for folder in ("core", "index", "server", "api", "ml", "eval", "scripts"):
        for path in (root / folder).rglob("*.py"):
            assert "import heapq" not in path.read_text(encoding="utf-8"), path
