// Unit tests for the widget's "Coming up" section and the calendar card it opens
// (extension/shared.js: upcomingCollapsed / upcomingView, toggleDeadline, semesterName /
// calendarRow; widget.js and ui.js render exactly what these return).
// tests/test_extension_js.py runs: fake chrome + context.js + shared.js + the English and
// Korean messages (EN_MESSAGES, KO_MESSAGES) + this file, with JavaScriptCore. Output: "RESULT {...}".

let passed = 0;
const failures = [];
let queue = Promise.resolve();
function test(name, fn) {
  queue = queue.then(() => fn()).then(() => { passed++; }, (e) => { failures.push(`${name}: ${e.message}`); });
}
function ok(value, message) { if (!value) throw new Error(message || "expected a truthy value"); }
function eq(actual, expected) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`expected ${b}, got ${a}`);
}

const S = globalThis.SejongShared;
const C = globalThis.SejongContext;
const T = S.makeTranslator(EN_MESSAGES); // strict: a missing key throws
const T_KO = S.makeTranslator(KO_MESSAGES, T); // Korean UI, English where ko has no text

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

// ------------------------------------------------------------------ item click: open / close / switch

test("toggleDeadline: open, the same item closes, another item switches", () => {
  let state = S.toggleDeadline(null, "cal.tuition");
  eq(state, { open: "cal.tuition", action: "open" });
  eq(S.toggleDeadline(state.open, "cal.tuition"), { open: null, action: "close" });
  state = S.toggleDeadline(state.open, "cal.registration");
  eq(state, { open: "cal.registration", action: "switch" });
  state = S.toggleDeadline(state.open, "cal.registration");
  eq(state, { open: null, action: "close" });
  eq(S.toggleDeadline(state.open, "cal.tuition"), { open: "cal.tuition", action: "open" }); // opens again
});

test("toggleDeadline: an item without a calendar topic changes nothing", () => {
  eq(S.toggleDeadline(null, null), { open: null, action: "none" });
  eq(S.toggleDeadline("cal.tuition", null), { open: "cal.tuition", action: "none" });
});

// ------------------------------------------------------------------ semester label (calendar card)

test("semesterName: 1학기 / 여름학기 / 2학기 / 겨울학기 in English", () => {
  eq(S.semesterName("2026/1학기", T), "Spring 2026");
  eq(S.semesterName("2026/여름학기", T), "Summer 2026");
  eq(S.semesterName("2026/2학기", T), "Fall 2026");
  eq(S.semesterName("2026/겨울학기", T), "Winter 2026");
  eq(S.semesterName("2027/1학기", T), "Spring 2027");
});

test("semesterName: the Korean UI keeps the Korean name; unknown or missing gives nothing", () => {
  eq(S.semesterName("2026/겨울학기", T_KO), "2026 겨울학기");
  eq(S.semesterName("2026/1학기", T_KO), "2026 1학기");
  for (const bad of [undefined, null, "", "겨울학기", "2026/계절학기", "2026"]) eq(S.semesterName(bad, T), "");
});

test("calendarRow: the semester goes before the dates; Coming up items stay short", () => {
  const row = { semester: "2026/겨울학기", title_ko: "등록금 고지", title_en: "Tuition bill",
                start: "2026-12-08", end: "2026-12-09", time: "10:00–16:59", status: "upcoming" };
  eq(S.calendarRow(row, T).dates, "Winter 2026 · 8 Dec – 9 Dec 2026, 10:00–16:59");
  ok(S.calendarRow(row, T_KO).dates.startsWith("2026 겨울학기 · "));
  eq(S.calendarRow({ ...row, semester: undefined }, T).dates, "8 Dec – 9 Dec 2026, 10:00–16:59");
  const item = { ...row, days_to_start: 6, days_to_end: 7 };
  eq(S.upcomingView([item], true, T).header, "Coming up · Tuition bill: in 6 days");
  eq(T("deadline_item", [S.deadlineBadge(item, T).title, S.deadlineBadge(item, T).when]), "Tuition bill: in 6 days");
});

queue.then(() => print("RESULT " + JSON.stringify({ passed, failures })));
