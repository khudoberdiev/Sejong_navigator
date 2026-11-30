// LRU cache (least recently used) for the "Recent" list: the last pages a student was guided to.
// background.js keeps it in chrome.storage.local (recentPages); ui.js shows it when the search
// box is empty. Only a menu item's id and its name are stored: never page content.
//
// How it works: a hash map + a doubly linked list.
//   * the map finds a key's node in O(1): key -> node
//   * the list keeps the order of use: head = most recent, tail = least recent.
//     Two sentinel nodes (head and tail) mean a real node always has a prev and a next, so
//     linking and unlinking never need a special case for the ends.
//   get(key)        O(1): find the node, move it to the front
//   put(key, value) O(1): update + move to the front, or add at the front; when the cache is
//                         over capacity, drop the node just before the tail (least recent)
//   toArray()       O(n): walk from the head, most recent first
// Memory O(capacity).
(function (root) {
  "use strict";

  class Node {
    constructor(key, value) {
      this.key = key;
      this.value = value;
      this.prev = null;
      this.next = null;
    }
  }

  class LRUCache {
    constructor(capacity) {
      if (!Number.isInteger(capacity) || capacity < 1) throw new Error("capacity must be a whole number >= 1");
      this.capacity = capacity;
      this.map = new Map();       // key -> Node
      this.head = new Node(null, null); // sentinel: head.next is the most recent
      this.tail = new Node(null, null); // sentinel: tail.prev is the least recent
      this.head.next = this.tail;
      this.tail.prev = this.head;
    }

    get size() { return this.map.size; }

    has(key) { return this.map.has(key); }

    // The value for key (and it becomes the most recent), or undefined.
    get(key) {
      const node = this.map.get(key);
      if (!node) return undefined;
      this._unlink(node);
      this._addFront(node);
      return node.value;
    }

    // Add or update key; it becomes the most recent. Over capacity: drop the least recent.
    put(key, value) {
      let node = this.map.get(key);
      if (node) {
        node.value = value;
        this._unlink(node);
      } else {
        node = new Node(key, value);
        this.map.set(key, node);
      }
      this._addFront(node);
      if (this.map.size > this.capacity) {
        const oldest = this.tail.prev;
        this._unlink(oldest);
        this.map.delete(oldest.key);
      }
    }

    // [{ key, value }], most recent first.
    toArray() {
      const out = [];
      for (let node = this.head.next; node !== this.tail; node = node.next) out.push({ key: node.key, value: node.value });
      return out;
    }

    // Rebuild a cache from toArray() output (most recent first), e.g. after reading storage.
    // Puts the entries oldest first, so the order comes back the same. Extra entries are dropped.
    static fromArray(capacity, entries) {
      const cache = new LRUCache(capacity);
      const list = Array.isArray(entries) ? entries.slice(0, capacity) : [];
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] && list[i].key !== undefined) cache.put(list[i].key, list[i].value);
      }
      return cache;
    }

    _unlink(node) {
      node.prev.next = node.next;
      node.next.prev = node.prev;
      node.prev = node.next = null;
    }

    _addFront(node) {
      node.prev = this.head;
      node.next = this.head.next;
      this.head.next.prev = node;
      this.head.next = node;
    }
  }

  // "Recent" in chrome.storage.local: [{ key: menu item id, value: name }], most recent first.
  const RECENT_KEY = "recentPages";
  const RECENT_CAPACITY = 5;

  // The stored list after visiting item (id + name only). stored: what storage had (any shape).
  function addRecent(stored, item) {
    const cache = LRUCache.fromArray(RECENT_CAPACITY, stored);
    if (item && typeof item.id === "string" && item.id) cache.put(item.id, String(item.name || ""));
    return cache.toArray();
  }

  root.SejongLRU = Object.freeze({ LRUCache, addRecent, RECENT_KEY, RECENT_CAPACITY });
})(globalThis);
