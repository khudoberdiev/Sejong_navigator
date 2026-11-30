// Unit tests for extension/lru.js. tests/test_extension_js.py glues lru.js + this file
// together and runs them with macOS JavaScriptCore (no browser, no Node). Output: "RESULT {...}".

const { LRUCache, addRecent, RECENT_CAPACITY } = globalThis.SejongLRU;
let passed = 0;
const failures = [];

function test(name, fn) {
  try { fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); }
}
function eq(actual, expected) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`expected ${b}, got ${a}`);
}
function ok(value, message) { if (!value) throw new Error(message || "expected a truthy value"); }
const keys = (cache) => cache.toArray().map((e) => e.key);

test("put and get", () => {
  const c = new LRUCache(3);
  c.put("a", 1);
  c.put("b", 2);
  eq(c.get("a"), 1);
  eq(c.get("b"), 2);
  eq(c.get("missing"), undefined);
  eq(c.size, 2);
  ok(c.has("a") && !c.has("missing"));
});

test("get moves the item to the front", () => {
  const c = new LRUCache(3);
  c.put("a", 1); c.put("b", 2); c.put("c", 3);
  eq(keys(c), ["c", "b", "a"]);
  c.get("a");
  eq(keys(c), ["a", "c", "b"]);
});

test("updating a key moves it to the front with the new value", () => {
  const c = new LRUCache(3);
  c.put("a", 1); c.put("b", 2);
  c.put("a", 10);
  eq(c.toArray(), [{ key: "a", value: 10 }, { key: "b", value: 2 }]);
  eq(c.size, 2);
});

test("eviction drops the least recently used", () => {
  const c = new LRUCache(3);
  c.put("a", 1); c.put("b", 2); c.put("c", 3);
  c.get("a");          // order: a, c, b  -> b is the least recent
  c.put("d", 4);
  eq(keys(c), ["d", "a", "c"]);
  eq(c.get("b"), undefined);
  c.put("e", 5);       // c is now the least recent
  eq(keys(c), ["e", "d", "a"]);
});

test("capacity 1 keeps only the newest", () => {
  const c = new LRUCache(1);
  c.put("a", 1);
  c.put("b", 2);
  eq(c.toArray(), [{ key: "b", value: 2 }]);
  c.put("b", 3);
  eq(c.toArray(), [{ key: "b", value: 3 }]);
});

test("toArray order: most recent first, empty cache is []", () => {
  eq(new LRUCache(2).toArray(), []);
  const c = new LRUCache(5);
  for (const k of ["a", "b", "c"]) c.put(k, k.toUpperCase());
  eq(c.toArray(), [{ key: "c", value: "C" }, { key: "b", value: "B" }, { key: "a", value: "A" }]);
});

test("bad capacity throws", () => {
  for (const cap of [0, -1, 1.5, "3", undefined]) {
    let threw = false;
    try { new LRUCache(cap); } catch (e) { threw = true; }
    ok(threw, String(cap));
  }
});

test("fromArray keeps the stored order and the capacity", () => {
  const stored = [{ key: "c", value: 3 }, { key: "b", value: 2 }, { key: "a", value: 1 }];
  eq(LRUCache.fromArray(5, stored).toArray(), stored);
  eq(keys(LRUCache.fromArray(2, stored)), ["c", "b"]);
  eq(LRUCache.fromArray(3, null).toArray(), []);
  eq(LRUCache.fromArray(3, [null, { nokey: 1 }]).toArray(), []);
});

test("many operations match a simple list model", () => {
  const c = new LRUCache(4);
  let model = []; // most recent first
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 500; i++) {
    const key = "k" + rand(8);
    if (rand(2)) {
      c.put(key, i);
      model = [{ key, value: i }].concat(model.filter((e) => e.key !== key)).slice(0, 4);
    } else {
      const found = model.find((e) => e.key === key);
      eq(c.get(key), found ? found.value : undefined);
      if (found) model = [found].concat(model.filter((e) => e.key !== key));
    }
    eq(c.toArray(), model);
  }
});

test("addRecent: id and name only, newest first, at most 5", () => {
  eq(RECENT_CAPACITY, 5);
  let stored = [];
  for (const id of ["p1", "p2", "p3", "p4", "p5", "p6"]) stored = addRecent(stored, { id, name: id + " name", page: "secret" });
  eq(stored.map((e) => e.key), ["p6", "p5", "p4", "p3", "p2"]);
  eq(stored[0], { key: "p6", value: "p6 name" }); // nothing else from the item is kept
  stored = addRecent(stored, { id: "p3", name: "p3 name" });
  eq(stored.map((e) => e.key), ["p3", "p6", "p5", "p4", "p2"]);
  eq(addRecent(undefined, { id: "x", name: "X" }), [{ key: "x", value: "X" }]);
  eq(addRecent([{ key: "x", value: "X" }], null), [{ key: "x", value: "X" }]);
});

print("RESULT " + JSON.stringify({ passed, failures }));
