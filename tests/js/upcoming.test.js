// Unit tests for the widget's collapsible "Coming up" section (extension/shared.js
// upcomingCollapsed / upcomingView; widget.js renders exactly what upcomingView returns).
// tests/test_extension_js.py runs: fake chrome + context.js + shared.js + the English
// messages (EN_MESSAGES) + this file, with JavaScriptCore. Output: "RESULT {...}".

let passed = 0;
const failures = [];
let queue = Promise.resolve();
function test(name, fn) {
  queue = queue.then(() => fn()).then(() => { passed++; }, (e) => { failures.push(`${name}: ${e.message}`); });
}
function eq(actual, expected) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`expected ${b}, got ${a}`);
}

const S = globalThis.SejongShared;
const C = globalThis.SejongContext;
const T = S.makeTranslator(EN_MESSAGES); // strict: a missing key throws

const EVENTS = [
  { title_en: "Tuition bill", title_ko: "등록금 고지", days_to_start: -5, days_to_end: 2 },
  { title_en: "Course registration", title_ko: "수강신청", days_to_start: 3, days_to_end: 5 },
];

// The widget's click handler, on the same calls: flip, then save for every tab.
async function toggle(collapsed) {
  const next = !collapsed;
  await C.storageSet({ [S.UPCOMING_COLLAPSED_KEY]: next });
  return next;
}
async function load() {
  const stored = await C.storageGet([S.UPCOMING_COLLAPSED_KEY]);
  return S.upcomingCollapsed(stored[S.UPCOMING_COLLAPSED_KEY]);
}

test("collapsed by default: nothing stored yet", async () => {
  eq(S.UPCOMING_COLLAPSED_KEY, "upcomingCollapsed");
  eq(S.upcomingCollapsed(undefined), true);
  eq(S.upcomingCollapsed(true), true);
  eq(S.upcomingCollapsed(false), false);
  eq(await load(), true);
});

test("toggling is saved and survives a reload (a new widget reads it back)", async () => {
  let collapsed = await load();
  collapsed = await toggle(collapsed);
  eq(collapsed, false);
  eq(await load(), false);                       // the next page / reload: still open
  collapsed = await toggle(collapsed);
  eq(collapsed, true);
  eq(await load(), true);
});

test("collapsed: one line with the nearest date, list folded", () => {
  eq(S.upcomingView(EVENTS, true, T), {
    hidden: false, collapsed: true, expanded: "false",
    header: "Coming up · Tuition bill: ends in 2 days", title: "Show all upcoming dates",
  });
});

test("expanded: just the heading, aria-expanded true", () => {
  eq(S.upcomingView(EVENTS, false, T), {
    hidden: false, collapsed: false, expanded: "true",
    header: "Coming up", title: "Hide the list of upcoming dates",
  });
});

test("collapsed summary for an event that has not started; Korean-only title", () => {
  eq(S.upcomingView([EVENTS[1]], true, T).header, "Coming up · Course registration: in 3 days");
  eq(S.upcomingView([{ title_ko: "종강일", days_to_start: 1, days_to_end: 1 }], true, T).header, "Coming up · 종강일: tomorrow");
});

test("no upcoming events: the whole section is hidden, either way", () => {
  for (const events of [[], null, undefined]) {
    eq(S.upcomingView(events, true, T).hidden, true);
    eq(S.upcomingView(events, false, T).hidden, true);
  }
});

queue.then(() => print("RESULT " + JSON.stringify({ passed, failures })));
