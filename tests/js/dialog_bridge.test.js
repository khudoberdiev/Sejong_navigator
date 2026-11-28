// AI-generated — to be rewritten by me
// alert()/confirm() translation, end to end without a browser. tests/test_popup_translation.py
// glues: this file's PRELUDE part (fakes) + shared.js + context.js + i18n.js + dialog_bridge.js +
// page_hook.js + this file's TESTS part, and runs it with macOS JavaScriptCore.
// In Chrome page_hook.js runs in the page's world and dialog_bridge.js in the isolated world;
// they share only the DOM (here: the fake document), which is all the protocol uses.
// Output: one "RESULT {...}" line.

// ==== PRELUDE
var SENT = [];          // every chrome.runtime.sendMessage
var NATIVE = [];        // what the "native" dialogs showed
var LISTENERS = {};     // fake document events
var STORAGE_LISTENERS = [];
var GONE = false;
var TIMERS = [];
const invalid = () => { throw new Error("Extension context invalidated."); };
globalThis.setTimeout = (fn) => { TIMERS.push(fn); return TIMERS.length; };
globalThis.location = { hostname: "portal.sejong.ac.kr" };
globalThis.Event = class { constructor(type) { this.type = type; } };
const ATTRS = new Map();
globalThis.document = {
  documentElement: {
    setAttribute: (k, v) => ATTRS.set(k, String(v)),
    getAttribute: (k) => (ATTRS.has(k) ? ATTRS.get(k) : null),
    removeAttribute: (k) => ATTRS.delete(k),
  },
  addEventListener: (type, fn) => { (LISTENERS[type] = LISTENERS[type] || []).push(fn); },
  removeEventListener: (type, fn) => { LISTENERS[type] = (LISTENERS[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { for (const fn of (LISTENERS[ev.type] || []).slice()) fn(ev); return true; },
};
globalThis.window = globalThis;
globalThis.alert = function (message) { NATIVE.push(String(message)); };
globalThis.confirm = function (message) { NATIVE.push(String(message)); return "the site's answer"; };
globalThis.chrome = {
  runtime: {
    get id() { return GONE ? undefined : "fake"; },
    sendMessage(msg) {
      if (GONE) invalid();
      SENT.push(JSON.stringify(msg));
      if (msg.type === "glossary:get") return Promise.resolve({ ok: true, data: { terms: GLOSSARY.terms, phrases: PHRASEBOOK.phrases } });
      return Promise.resolve({ ok: false, error: "no handler" });
    },
    getURL: (p) => "chrome-extension://fake/" + p,
    onMessage: { addListener() {}, removeListener() {} },
  },
  storage: {
    local: { get: () => (GONE ? invalid() : Promise.resolve({ translatePopups: true })), set: () => Promise.resolve() },
    onChanged: { addListener: (fn) => STORAGE_LISTENERS.push(fn), removeListener() {} },
  },
  i18n: { getMessage: (key) => (EN_MESSAGES[key] ? EN_MESSAGES[key].message : "") },
};
// ==== TESTS
let passed = 0;
const failures = [];
function test(name, fn) { try { fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); } }
function eq(a, b) { const x = JSON.stringify(a), y = JSON.stringify(b); if (x !== y) throw new Error(`expected ${y}, got ${x}`); }
function ok(v, m) { if (!v) throw new Error(m || "expected a truthy value"); }
const attr = (k) => document.documentElement.getAttribute(k);
const MSG = "성적 조회 기간이 곧 시작됩니다."; // not in the phrasebook: key words
const T = (key) => EN_MESSAGES[key].message;

test("the hook is installed and says so on <html>", () => {
  eq(attr("data-sejong-nav-hook"), "alert confirm");
  ok(window.__sejongNavHook === true);
  ok(String(window.alert).indexOf("english(") >= 0, "window.alert is our wrapper");
});

test("page load: before the glossary arrives, the dialog shows the site's text unchanged", () => {
  eq(attr("data-sejong-nav-bridge"), "loading");
  NATIVE.length = 0;
  alert(MSG);
  eq(NATIVE, [MSG]);
  eq(attr("data-sejong-nav-last"), "glossary not loaded yet");
  eq(attr("data-sejong-nav-dialog"), null);
});

// The glossary and the setting arrive asynchronously (as from background.js / storage): wait
// (microtasks only, at most 200) until the bridge says so.
function whenReady(fn, left) {
  if (left <= 0 || /^ready/.test(attr("data-sejong-nav-bridge") || "")) return fn();
  return Promise.resolve().then(() => whenReady(fn, left - 1));
}
whenReady(() => {
  test("bridge ready: setting and glossary loaded", () => {
    ok(/^ready \d{3}$/.test(attr("data-sejong-nav-bridge")), attr("data-sejong-nav-bridge"));
  });

  test("alert(): the key words go into the dialog, under the site's message", () => {
    NATIVE.length = 0;
    const result = alert(MSG);
    eq(result, undefined);
    eq(NATIVE.length, 1);
    const shown = NATIVE[0];
    ok(shown.indexOf(MSG + "\n\n" + T("dialog_key_terms") + "\n") === 0, shown);
    ok(shown.indexOf("성적 = grades") > 0 && shown.indexOf("조회 = view") > 0, shown);
    ok(!/sexual/i.test(shown));
    eq(attr("data-sejong-nav-last"), "key words 3");
    eq([attr("data-sejong-nav-dialog"), attr("data-sejong-nav-dialog-reply")], [null, null]); // cleaned up
  });

  test("phrasebook: a known message gets the full English sentence the first time", () => {
    const queued = TIMERS.length;
    NATIVE.length = 0;
    alert("서비스 기간이 아닙니다.");
    eq(NATIVE, ["서비스 기간이 아닙니다.\n\n" + T("dialog_english_heading") + "\nThis service is not open right now."]);
    eq(attr("data-sejong-nav-last"), "phrasebook");
    NATIVE.length = 0;
    alert(" 조회된  내역이 없습니다 ");          // other spacing, no full stop
    alert("세션이 만료되었습니다.\n다시 로그인해 주세요."); // two known sentences
    ok(NATIVE[0].endsWith("\nNo records found."), NATIVE[0]);
    ok(NATIVE[1].endsWith("\nYour session has expired. Please log in again."), NATIVE[1]);
    eq(TIMERS.length, queued); // known messages need no background translation
  });

  test("confirm(): English added, the site's return value unchanged", () => {
    NATIVE.length = 0;
    eq(confirm("휴학 신청을 하시겠습니까?"), "the site's answer");
    ok(NATIVE[0].indexOf("휴학 = leave of absence") > 0, NATIVE[0]);
  });

  test("no Hangul, no glossary word: the dialog is left alone", () => {
    NATIVE.length = 0;
    alert("Session TimeOut");
    alert("안녕하세요");
    eq(NATIVE, ["Session TimeOut", "안녕하세요"]);
    eq(attr("data-sejong-nav-last"), "no glossary words");
  });

  test("the site replaces window.alert later: its function is wrapped too, English added once", () => {
    const seen = [];
    const before = window.alert;
    window.alert = function (m) { seen.push(m); return before(m); }; // a logging wrapper
    NATIVE.length = 0;
    alert("등록금 고지서");
    eq(seen.length, 1);
    ok(seen[0].indexOf("등록금 = tuition") > 0, seen[0]);
    eq(NATIVE, [seen[0]]); // our inner wrapper did not add a second English block
    window.alert = before;
  });

  test("pop-up text is never sent to background.js", () => {
    eq(SENT.map((s) => JSON.parse(s).type).filter((type) => type !== "glossary:get"), []);
    ok(SENT.every((s) => s.indexOf("성적") < 0 && s.indexOf("휴학") < 0));
  });

  test("Settings → translate pop-ups off: no English", () => {
    for (const fn of STORAGE_LISTENERS) fn({ translatePopups: { newValue: false } }, "local");
    eq(attr("data-sejong-nav-bridge"), "off");
    NATIVE.length = 0;
    alert(MSG);
    eq(NATIVE, [MSG]);
    for (const fn of STORAGE_LISTENERS) fn({ translatePopups: { newValue: true } }, "local");
    eq(attr("data-sejong-nav-bridge").slice(0, 5), "ready");
  });

  test("extension reloaded: the old bridge stops answering, dialogs still work", () => {
    GONE = true;
    NATIVE.length = 0;
    alert(MSG);
    eq(NATIVE, [MSG]);
    eq(attr("data-sejong-nav-bridge"), "gone");
  });

  print("RESULT " + JSON.stringify({ passed, failures }));
}, 200);
