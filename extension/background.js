// Service worker. Its jobs:
//   1. The only code that talks to the backend (BACKEND_URL in config.js).
//   2. Keeps the menu recorder's data in chrome.storage.local and merges what content scripts send.
//   3. Runs the on-page guide: keeps the active guide in chrome.storage.session, asks every
//      frame of a tab which path steps it can see, tells one frame to highlight the step,
//      and advances the step when the user clicks the highlight.
//   4. Serves the Korean → English label pairs for Keep-English.
//   5. Serves the pop-up translation's glossary (extension/data/glossary.json). Pop-up TEXT never
//      comes here: content.js translates it in the page's frame, on this computer.
//   6. Serves the UI: the floating widget's state, styles and messages; Display setting.
//   7. Keeps the "Recent" list: the last 5 pages a guide reached (lru.js), id + name only.
importScripts("config.js", "shared.js", "context.js", "i18n.js");
importScripts("lru.js"); // the "Recent" list (job 7)

const { BACKEND_URL } = self.SEJONG_CONFIG;
const S = self.SejongShared;
const I = self.SejongI18n;
const t = (key, subs) => I.t(key, subs);
I.init().catch(() => {});

// The floating widget (a content script) re-renders on guide changes, so it may watch
// chrome.storage.session. Only this extension's own scripts get access, never the page.
// background.js stays the ONLY writer; every write waits for this first.
const sessionReady = chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" }).catch(() => {});

// Settings → Display: "widget" (default: the floating widget on Sejong pages) or "panel"
// (Chrome's side panel). With the panel, the toolbar icon opens it; with the widget, the
// toolbar icon shows/hides the widget on a Sejong tab and opens the panel anywhere else.
// The widget's × hides it on every Sejong tab (widgetHidden in chrome.storage.local) and stops
// the guide; the toolbar icon then shows it again, in the FULL view (S.toolbarAction).
async function applyDisplay() {
  const { display } = await chrome.storage.local.get("display");
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: display === "panel" }).catch(() => {});
}
applyDisplay();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.display) applyDisplay();
});

// Fires only in widget mode (in panel mode Chrome opens the panel itself).
chrome.action.onClicked.addListener(async (tab) => {
  const onSejong = !!S.siteOfUrl(tab.url);
  // sidePanel.open must be called right away (still the user gesture), before any await.
  if (!onSejong) chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  const { widgetHidden } = await chrome.storage.local.get("widgetHidden");
  const actions = S.toolbarAction(onSejong, !!widgetHidden);
  if (actions.includes("show")) {
    // every Sejong tab's content.js sees the change and creates the widget, in the full view
    await chrome.storage.local.set({ widgetHidden: false, widgetMode: "full" });
    if (onSejong && !(await sendToFrame(tab.id, 0, { type: "widget:ping" }))) await injectContentScript(tab.id);
  }
  if (actions.includes("toggle")) {
    const answer = await sendToFrame(tab.id, 0, { type: "widget:toggle" });
    // The content script is not in this tab yet (opened before the extension was reloaded).
    if (!answer && await injectContentScript(tab.id)) sendToFrame(tab.id, 0, { type: "widget:toggle" });
  }
});

// The widget's ×: hide it on every Sejong tab and stop a running guide (as Stop does), so no
// frame or arrow is left on any page.
async function closeWidget() {
  await chrome.storage.local.set({ widgetHidden: true });
  if (S.isGuide(await getGuide())) await endGuide("stopped");
  await clearExtra();
  return true;
}

// ------------------------------------------------------------------ 1. backend

async function apiGet(path, params) {
  const url = `${BACKEND_URL}${path}?${new URLSearchParams(params)}`;
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(t("backend_unreachable", [BACKEND_URL]));
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && body.detail) || t("http_error", [res.status]));
  return body;
}

// The academic-calendar card (backend GET /calendar: core/calendar.py), or null. today: the
// user's local date. Its buttons name menu items by id: the full items come from the bundled
// menu map (the UI routes to them like to a search result).
// query: a free-text question (q), or {topic} for a hint's "See dates" (an exact lookup).
async function calendarCard(query, today) {
  const params = typeof query === "object" && query ? { topic: String(query.topic || "") } : { q: query };
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(today || ""))) params.today = today;
  const card = await apiGet("/calendar", params);
  if (!card) return null;
  const items = new Map((await menuItems()).map((i) => [i.id, i]));
  return Object.assign({}, card, {
    buttons: (card.buttons || []).filter((b) => items.has(b.item)).map((b) => ({ label: b.label, item: items.get(b.item) })),
  });
}

// The widget's deadline badge (backend GET /upcoming: core/calendar.py upcoming): the next 3
// academic-calendar events that have not ended. Only the user's local date is sent: nothing personal.
async function upcomingEvents(today) {
  const params = { n: "3" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(today || ""))) params.today = today;
  const answer = await apiGet("/upcoming", params);
  return (answer && answer.events) || [];
}

// ------------------------------------------------------------------ 2. recorder

// Every change goes through this queue, so clicks arriving from several frames
// at the same moment never overwrite each other.
let queue = Promise.resolve();
function withStore(change) {
  const run = queue.then(async () => {
    const { recStore = S.newStore() } = await chrome.storage.local.get("recStore");
    const result = change(recStore);
    await chrome.storage.local.set({ recStore });
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

async function isRecording() {
  const { recording = false } = await chrome.storage.local.get("recording");
  return recording;
}

function showBadge(on) {
  chrome.action.setBadgeText({ text: on ? "REC" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#c3002f" });
}
isRecording().then(showBadge);

function recorderState(store, recording) {
  return {
    recording,
    count: S.listForReview(store).length,
    chain: store.chain.map((id) => ({ id, label: S.displayName(store.items[id]) })),
    items: S.listForReview(store),
    canUndo: store.history.length > 0,
  };
}

async function framesOf(tabId) {
  return (await chrome.webNavigation.getAllFrames({ tabId })) || [];
}

function sendToFrame(tabId, frameId, message) {
  return chrome.tabs.sendMessage(tabId, message, { frameId }).catch(() => null);
}

async function scanTab(tabId) {
  const frames = await framesOf(tabId);
  const answers = await Promise.all(frames.map((f) => sendToFrame(tabId, f.frameId, { type: "rec:scanFrame" })));
  let created = 0;
  let scanned = 0;
  await withStore((store) => {
    for (const answer of answers) {
      if (!answer || !answer.site) continue;
      scanned += 1;
      created += S.applyScan(store, answer.site, answer.paths).length;
    }
  });
  return { created, frames: scanned };
}

// ------------------------------------------------------------------ 3. guide

// ONE active guide for the whole browser, in chrome.storage.session, so it survives page
// loads, this worker going to sleep, and SSO opening SJPT in a new tab. This worker is the
// only writer; the side panel reads and watches these keys.
//   activeGuide        { route, step, targetId, startedAt, context }  (S.newGuide; context: indices of
//                      steps that are headings, not clickable: passed without a click)
//   guideView:<tabId>  { startedAt, shown, step, sejong, korOnly, injectFailed, at }  what that tab highlights now
//                      (korOnly: index of the next step if it exists only in Korean mode, else -1;
//                      injectFailed: a Sejong page where the content script could not be injected)
//   guideLast          { outcome: "finished" | "stopped", targetId, name, at, already, hint, calendarTopic, extra }
//                      (already: started on the target page itself; hint: a message key from
//                      data/hints.json for what to do next on that page; calendarTopic: its
//                      "See dates"; extra: its button is highlighted as an extra step)
//   guideExtra         { tabId, selector, site, targetId, startedAt }  the optional extra step: a
//                      hint's target_selector, highlighted in that tab until clicked, a new guide,
//                      Stop or the widget's ×
const GUIDE = "activeGuide";
const viewKey = (tabId) => `guideView:${tabId}`;
const SEJONG_TABS = ["portal", "sjpt", "ecampus", "library"].map((h) => `*://${h}.sejong.ac.kr/*`);

let guideQueue = Promise.resolve();
// change(guide) returns the new guide, null to delete it, or undefined to keep it as is.
function updateGuide(change) {
  const run = guideQueue.then(async () => {
    await sessionReady;
    const before = (await chrome.storage.session.get(GUIDE))[GUIDE] || null;
    const after = change(before);
    if (after === undefined) return before;
    if (after === null) await chrome.storage.session.remove(GUIDE);
    else await chrome.storage.session.set({ [GUIDE]: after });
    return after;
  });
  guideQueue = run.catch(() => {});
  return run;
}
const getGuide = () => updateGuide(() => undefined);

// The content script is missing from a Sejong tab that was already open when the extension was
// installed or reloaded: Chrome injects manifest content scripts only into pages loaded later.
// Inject the same files now (all frames). Tried once per page load (injectTried, cleared when the
// tab navigates), so a page that refuses it is not hammered. → true if the injection ran.
// The manifest's three content_scripts entries, in their order: main (page world, document_start),
// early (isolated, document_start: the alert()/confirm() bridge), isolated (document_idle).
const CONTENT_FILES = {
  css: ["content.css"],
  main: ["page_hook.js"],
  early: ["config.js", "shared.js", "context.js", "i18n.js", "dialog_bridge.js"],
  isolated: ["ui.js", "widget.js", "content.js"],
};
const injectTried = new Set();
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => { if (frameId === 0) injectTried.delete(tabId); });

async function injectContentScript(tabId) {
  if (injectTried.has(tabId)) return false;
  injectTried.add(tabId);
  try {
    const target = { tabId, allFrames: true };
    await chrome.scripting.insertCSS({ target, files: CONTENT_FILES.css });
    await chrome.scripting.executeScript({ target, files: CONTENT_FILES.main, world: "MAIN" });
    await chrome.scripting.executeScript({ target, files: CONTENT_FILES.early.concat(CONTENT_FILES.isolated) });
    return true;
  } catch (e) {
    return false; // e.g. an error page, or the tab is still loading
  }
}

// Each frame answers {site, lang, visible, hidden, here}: steps on screen, steps in the DOM but
// hidden (inside a collapsed menu), and steps whose link points to the page the frame shows.
// Only visible steps can be highlighted, so a hidden step shows its nearest visible parent step
// instead (pickStep takes the deepest visible one).
async function probeTab(tabId, route) {
  const frames = await framesOf(tabId).catch(() => []);
  const probes = (await Promise.all(frames.map(async (f) => {
    const answer = await sendToFrame(tabId, f.frameId, { type: "guide:probe", path: route });
    return answer ? {
      frameId: f.frameId, site: answer.site || null, lang: answer.lang || null,
      visible: answer.visible || [], hidden: answer.hidden || [], here: answer.here || [],
      context: answer.context || [],
    } : null;
  }))).filter(Boolean);
  return { frames, probes };
}

// starting: the first run right after guide:start (a guide that is done at once was started
// on the target page itself: "You are already on …").
async function runGuide(tabId, starting = false) {
  const guide = await getGuide();
  if (!S.isGuide(guide)) return { active: false };
  let { frames, probes } = await probeTab(tabId, guide.route);
  let injectFailed = false;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && S.contentScriptMissing(tab.url, probes.length)) {
    const injected = await injectContentScript(tabId);
    if (injected) ({ frames, probes } = await probeTab(tabId, guide.route));
    injectFailed = probes.length === 0; // still nobody answers: the user must reload the page
  }
  // Steps whose page is open in this tab are done (the library logo on the library home page:
  // clicking it would only reload the page). Checked when a guide starts and after every page
  // load or same-page navigation (#hash, history.pushState).
  // Context steps (a heading such as 좌석 현황 around the 더보기 button): nothing to click, so the
  // guide goes straight on to the next clickable step and never puts the frame on one.
  // (S.planGuide: done steps, context steps, which step to highlight.)
  const plan = S.planGuide(guide, S.stepsOnPage(guide.route, tab && tab.url), probes);
  if (plan.finished) { // the target page itself is open (also libseat, where nothing answers)
    const ended = await endGuide("finished", { startedAt: guide.startedAt, already: starting, tabId });
    if (ended) return { active: false, finished: true };
  }
  const last = guide.route.length - 1;
  const context = plan.context || [];
  const pick = plan.pick || { show: -1, step: guide.step };
  const target = pick.show >= 0 ? probes.find((p) => p.visible.includes(pick.show)) : null;
  // Save a forward jump and new context steps, unless the guide was stopped or replaced meanwhile.
  const now = await updateGuide((g) => {
    if (!g || g.startedAt !== guide.startedAt) return undefined;
    const merged = S.mergeContext(g.context, context, last);
    if (pick.step <= g.step && merged.length === (g.context || []).length) return undefined;
    return Object.assign({}, g, { step: Math.max(g.step, pick.step), context: merged });
  });
  if (!now || now.startedAt !== guide.startedAt) return { active: false };
  const korOnly = S.korOnlyStep(now, probes, pick.show);
  // The highlighted step opens another Sejong site in a new tab, and a tab of that site is
  // already open: content.js then catches the click and we focus that tab instead (reuse).
  const reuse = pick.show >= 0 && !!(await existingSiteTab(S.newTabSite(guide.route, pick.show), tabId));
  await Promise.all(frames.map((f) => sendToFrame(tabId, f.frameId, target && f.frameId === target.frameId
    ? { type: "guide:show", path: guide.route, index: pick.show, startedAt: guide.startedAt, reuse }
    : { type: "guide:clear", guiding: true })));
  const top = probes.find((p) => p.frameId === 0) || probes[0];
  const view = {
    startedAt: guide.startedAt, shown: pick.show, step: now.step, sejong: probes.length > 0, korOnly, injectFailed,
    site: top ? top.site : null, // which Sejong site this tab is on (guideStatus: "other-site")
    at: Date.now(),
  };
  await chrome.storage.session.set({ [viewKey(tabId)]: view });
  return Object.assign({ active: true, total: guide.route.length }, view);
}

// Page loads and clicks in several frames ask at almost the same time: debounce. Menus that
// are built by script (SJPT) may not exist yet when the page loads: look again a few times.
const GUIDE_DELAYS = [400, 1000, 2500, 5000];
const refreshTimers = {};
function scheduleGuide(tabId, attempt = 0) {
  clearTimeout(refreshTimers[tabId]);
  refreshTimers[tabId] = setTimeout(async () => {
    const r = await runGuide(tabId).catch(() => null);
    // Retry while the step to click is not on screen yet (nothing found, or only a parent).
    if (r && r.active && r.sejong && r.shown < r.step && attempt + 1 < GUIDE_DELAYS.length) scheduleGuide(tabId, attempt + 1);
  }, GUIDE_DELAYS[attempt]);
}

async function clearGuideEverywhere() {
  const all = await chrome.storage.session.get(null);
  await chrome.storage.session.remove(Object.keys(all).filter((k) => k.startsWith("guideView:")));
  const tabs = await chrome.tabs.query({ url: SEJONG_TABS }).catch(() => []);
  await Promise.all(tabs.map(async (tab) => {
    const frames = await framesOf(tab.id).catch(() => []);
    await Promise.all(frames.map((f) => sendToFrame(tab.id, f.frameId, { type: "guide:clear", guiding: false })));
  }));
}

async function startGuide(tabId, path, targetId) {
  const guide = S.newGuide(path, targetId, Date.now());
  if (!S.isGuide(guide)) throw new Error(t("no_path_to_follow"));
  await chrome.storage.session.remove(EXTRA);
  await updateGuide(() => null);
  await clearGuideEverywhere();
  await chrome.storage.session.remove("guideLast");
  await updateGuide(() => guide);
  return runGuide(tabId, true);
}

// opts.startedAt: end only that guide (a page check may race with a new guide:start).
// opts.tabId: the tab it finished in (where a hint's button is highlighted). → true if a guide was ended
async function endGuide(outcome, opts = {}) {
  let before = null;
  await updateGuide((g) => {
    if (opts.startedAt !== undefined && (!g || g.startedAt !== opts.startedAt)) return undefined;
    before = g;
    return null;
  });
  if (opts.startedAt !== undefined && !before) return false;
  await chrome.storage.session.remove(EXTRA);
  await clearGuideEverywhere();
  if (S.isGuide(before)) {
    const target = before.route[before.route.length - 1];
    const info = outcome === "finished" ? S.hintFor(await hintRules(), before.targetId) : null;
    const extra = info && info.target_selector && opts.tabId !== undefined
      ? { tabId: opts.tabId, selector: info.target_selector, site: target.site, targetId: before.targetId, startedAt: before.startedAt }
      : null;
    await chrome.storage.session.set({ guideLast: {
      outcome, targetId: before.targetId, name: target.name_ko || S.englishName(target) || target.id, at: Date.now(),
      already: !!opts.already, hint: info ? info.hint : null, calendarTopic: info ? info.calendar_topic : null, extra: !!extra,
    } });
    if (extra) {
      await chrome.storage.session.set({ [EXTRA]: extra });
      scheduleExtra(extra.tabId);
    }
    if (outcome === "finished") await rememberRecent({ id: before.targetId, name: target.name_ko || S.englishName(target) || target.id });
  }
  return true;
}

// ---- "Recent": the last pages a guide reached (lru.js). Only the menu item's id and name are
// stored, in chrome.storage.local: never page content, never anything personal.

let recentQueue = Promise.resolve(); // one write at a time, so two finishes never overwrite each other
function rememberRecent(item) {
  const L = self.SejongLRU;
  recentQueue = recentQueue.then(async () => {
    const stored = (await chrome.storage.local.get(L.RECENT_KEY))[L.RECENT_KEY];
    await chrome.storage.local.set({ [L.RECENT_KEY]: L.addRecent(stored, item) });
  }).catch(() => {});
  return recentQueue;
}

// → the full menu items (from the bundled menu map), most recent first; ids no longer in the map are skipped.
async function recentItems() {
  const L = self.SejongLRU;
  const stored = (await chrome.storage.local.get(L.RECENT_KEY))[L.RECENT_KEY];
  const items = new Map((await menuItems()).map((i) => [i.id, i]));
  return L.LRUCache.fromArray(L.RECENT_CAPACITY, stored).toArray().map((e) => items.get(e.key)).filter(Boolean);
}

// ---- the optional extra step: a hint's button (data/hints.json target_selector)

const EXTRA = "guideExtra";
let hintsCache = null;
async function hintRules() {
  if (!hintsCache) {
    hintsCache = await fetch(chrome.runtime.getURL("data/hints.json")).then((r) => r.json()).catch(() => ({ hints: [] }));
  }
  return hintsCache;
}

// Highlight the hint's button in its tab: every frame looks for the selector (nothing else on
// the page is read). The page may still be building it (SJPT): look again a few times.
const extraTimers = {};
function scheduleExtra(tabId, attempt = 0) {
  clearTimeout(extraTimers[tabId]);
  extraTimers[tabId] = setTimeout(async () => {
    const { [EXTRA]: extra } = await chrome.storage.session.get(EXTRA);
    if (!extra || extra.tabId !== tabId || S.isGuide(await getGuide())) return;
    const frames = await framesOf(tabId).catch(() => []);
    const answers = await Promise.all(frames.map((f) => sendToFrame(tabId, f.frameId, { type: "hint:show", extra })));
    if (!answers.some((a) => a && a.shown) && attempt + 1 < GUIDE_DELAYS.length) scheduleExtra(tabId, attempt + 1);
  }, GUIDE_DELAYS[attempt]);
}

// The button was clicked (the extra step is done), or the student moved on.
async function clearExtra() {
  const { [EXTRA]: extra } = await chrome.storage.session.get(EXTRA);
  if (!extra) return false;
  await chrome.storage.session.remove(EXTRA);
  const frames = await framesOf(extra.tabId).catch(() => []);
  await Promise.all(frames.map((f) => sendToFrame(extra.tabId, f.frameId, { type: "guide:clear", guiding: false })));
  const { guideLast } = await chrome.storage.session.get("guideLast");
  if (guideLast && guideLast.extra) await chrome.storage.session.set({ guideLast: Object.assign({}, guideLast, { extra: false }) });
  return true;
}

async function guideClicked(msg, sender) {
  let finished = false;
  let route = null;
  await updateGuide((g) => {
    if (!S.isGuide(g) || g.startedAt !== msg.startedAt) return undefined; // a click on an old guide's highlight
    route = g.route;
    const r = S.advanceGuide(g, msg.index);
    finished = r.finished;
    return finished ? undefined : r.guide;
  });
  if (finished) {
    await endGuide("finished", { tabId: sender.tab ? sender.tab.id : undefined });
  } else if (msg.reuse && route) {
    // content.js kept the link from opening yet another tab: continue in the open one.
    const site = S.newTabSite(route, msg.index);
    const reused = await focusSiteTab(site, sender.tab && sender.tab.id);
    if (!reused) { // it was closed in the meantime: open the step's link after all
      const url = route[msg.index].url || S.siteHome(site);
      if (url) await chrome.tabs.create({ url, openerTabId: sender.tab && sender.tab.id });
    }
  } else if (sender.tab) {
    scheduleGuide(sender.tab.id);
  }
  return { finished };
}

// ---- reusing tabs: one tab per Sejong site, not a new one on every run

async function existingSiteTab(site, excludeTabId) {
  if (!site) return null;
  const host = (S.siteHome(site) || "").replace(/^https?:\/\//, "");
  const tabs = await chrome.tabs.query({ url: `*://${host}/*` }).catch(() => []);
  return S.pickTabForSite(tabs, site, excludeTabId);
}

// Bring an open tab of `site` to the front and continue the guide there. → the tab, or null
async function focusSiteTab(site, excludeTabId) {
  const tab = await existingSiteTab(site, excludeTabId);
  if (!tab) return null;
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  scheduleGuide(tab.id);
  return tab;
}

// "Open Portal" (the step is on another site): reuse its open tab, else open its home page.
async function openSite(site, fromTabId) {
  if (!S.siteHome(site)) throw new Error(t("bad_url"));
  if (await focusSiteTab(site, fromTabId)) return "focused";
  await chrome.tabs.create({ url: S.siteHome(site), openerTabId: fromTabId });
  return "opened";
}

async function refreshIfGuiding(tabId) {
  if (tabId === undefined) return;
  if (S.isGuide(await getGuide())) return scheduleGuide(tabId);
  // after a page load in the tab of the extra step: show its button again
  const { [EXTRA]: extra } = await chrome.storage.session.get(EXTRA);
  if (extra && extra.tabId === tabId) scheduleExtra(tabId);
}
// Switching tabs, and top-level page loads (also non-Sejong pages, so the panel can say so).
chrome.tabs.onActivated.addListener(({ tabId }) => refreshIfGuiding(tabId));
chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => { if (frameId === 0) refreshIfGuiding(tabId); });
// Same-page navigation (a #hash link, history.pushState): no page load, but the step may be done.
chrome.webNavigation.onReferenceFragmentUpdated.addListener(({ tabId, frameId }) => { if (frameId === 0) refreshIfGuiding(tabId); });
chrome.webNavigation.onHistoryStateUpdated.addListener(({ tabId, frameId }) => { if (frameId === 0) refreshIfGuiding(tabId); });
chrome.tabs.onRemoved.addListener((tabId) => {
  injectTried.delete(tabId);
  chrome.storage.session.remove(viewKey(tabId));
});

// ------------------------------------------------------------------ 4. keep-English labels

// The menu map bundled with the extension (scripts/build_menu_map.py copies data/menu_map.json
// here), plus recorded items whose English name you filled in.
let bundledItems = null;
async function menuItems() {
  if (!bundledItems) {
    const res = await fetch(chrome.runtime.getURL("data/menu_map.json"));
    bundledItems = (await res.json()).items || [];
  }
  return bundledItems;
}

// → [[Korean label, [{en, selectors}]]]. en is the DISPLAY label (label_en: never "(home)").
// Items that share a Korean label each keep their own English label and selectors; content.js
// replaces a label only where the item's selector matches (S.pickEnglish).
async function labelPairs() {
  const { recStore } = await chrome.storage.local.get("recStore");
  const pairs = new Map();
  for (const item of (await menuItems()).concat(recStore ? Object.values(recStore.items) : [])) {
    const ko = S.cleanLabel(item.name_ko);
    const en = S.englishName(item);
    if (!ko || !en || ko === en) continue;
    if (!pairs.has(ko)) pairs.set(ko, []);
    pairs.get(ko).push({ en, selectors: S.selectorsFor(item) });
  }
  return [...pairs];
}

// ------------------------------------------------------------------ answer cards

// data/answers.json (copied by scripts/build_menu_map.py): short answers shown above the search
// results ("seat reservation": reading-room seats are issued at the kiosks).
let answersCache = null;
async function answerRules() {
  if (!answersCache) {
    answersCache = await fetch(chrome.runtime.getURL("data/answers.json")).then((r) => r.json()).catch(() => ({}));
  }
  return answersCache;
}

// → {message, actions: [{label, item}]} or null. item: the menu item (for its route).
async function answerCard(query) {
  const answer = S.answerFor(await answerRules(), query);
  if (!answer) return null;
  const items = new Map((await menuItems()).map((i) => [i.id, i]));
  return {
    message: answer.message,
    actions: (answer.actions || []).filter((a) => items.has(a.item)).map((a) => ({ label: a.label, item: items.get(a.item) })),
  };
}

// ------------------------------------------------------------------ 5. pop-up translation glossary

// data/glossary.json + the menu names, and data/phrasebook.json (whole messages with a ready
// English sentence); scripts/build_menu_map.py writes the extension's copies. They go to
// dialog_bridge.js; the pop-up text is never sent here.
let glossaryCache = null;
async function glossaryTerms() {
  if (!glossaryCache) {
    const read = (file, key) => fetch(chrome.runtime.getURL(file)).then((r) => r.json())
      .then((data) => data[key] || []).catch(() => []);
    const [terms, phrases] = await Promise.all([read("data/glossary.json", "terms"), read("data/phrasebook.json", "phrases")]);
    glossaryCache = { terms, phrases };
  }
  return glossaryCache;
}

// ------------------------------------------------------------------ messages

const HANDLERS = {
  "api:health": () => apiGet("/health", {}),
  "api:search": (m) => apiGet("/search", { q: m.query, k: m.k || self.SEJONG_CONFIG.SEARCH_K }),
  "api:suggest": (m) => apiGet("/suggest", { prefix: m.prefix }),
  "api:didYouMean": async (m) => (await apiGet("/did_you_mean", { q: m.query })).did_you_mean, // a string or null
  "api:route": (m) => apiGet("/route", { from: m.from, to: m.to }), // → full items, in click order
  "ui:answer": (m) => answerCard(String(m.query || "")),
  "ui:recent": () => recentItems(), // the "Recent" list under an empty search box
  "api:calendar": (m) => calendarCard(String(m.query || ""), m.today),
  "api:calendarTopic": (m) => calendarCard({ topic: m.topic }, m.today), // a hint's "See dates"
  "api:upcoming": (m) => upcomingEvents(m.today), // the widget's deadline badge

  "rec:state": async () => recorderState(await withStore((s) => s), await isRecording()),
  "rec:setRecording": async (m) => {
    await chrome.storage.local.set({ recording: !!m.on });
    showBadge(!!m.on);
    return true;
  },
  "rec:click": async (m, sender) => {
    if (!sender.tab || !(await isRecording())) return null;
    return withStore((store) => S.applyClick(store, m.site, m.steps));
  },
  "rec:scan": (m) => scanTab(m.tabId),
  "rec:newPath": () => withStore((store) => { store.chain = []; return true; }),
  "rec:undo": () => withStore((store) => S.undo(store)),
  "rec:delete": (m) => withStore((store) => S.deleteItem(store, m.id)),
  "rec:clear": () => withStore((store) => { Object.assign(store, S.newStore()); return true; }),
  "rec:export": () => withStore((store) => S.toMenuMap(store)),
  "rec:import": (m) => withStore((store) => S.mergeMenuMap(store, m.json).length),

  // From the panel ({tabId}: the active tab) or the widget (no tabId: the widget's own tab).
  "guide:start": (m, sender) => startGuide(m.tabId !== undefined ? m.tabId : sender.tab && sender.tab.id, m.path, m.targetId),
  "guide:stop": async () => { await clearExtra(); return endGuide("stopped"); },
  "hint:clicked": () => clearExtra(), // the hint's highlighted button was clicked: the extra step is done
  "guide:clicked": (m, sender) => guideClicked(m, sender),
  // From a content script (page or frame loaded, click) or from the panel ({tabId}).
  "guide:refresh": async (m, sender) => {
    await refreshIfGuiding(sender.tab ? sender.tab.id : m.tabId);
    return true;
  },

  "labels:get": () => labelPairs(),
  "glossary:get": () => glossaryTerms(), // glossary + phrasebook for the pop-up translation (no page text comes here)

  // ---- the floating widget (a content script: it cannot read extension files itself)
  "ui:tabId": (m, sender) => (sender.tab ? sender.tab.id : null),
  "ui:state": async (m, sender) => guideStateFor(sender.tab ? sender.tab.id : m.tabId),
  "ui:css": () => uiCss(),
  "ui:arrowCss": () => arrowCssText(),
  "ui:translationCss": () => translationCssText(),
  "widget:close": () => closeWidget(),
  "tab:open": async (m, sender) => {
    if (!sender.tab || !/^https?:\/\//i.test(String(m.url))) throw new Error(t("bad_url"));
    await chrome.tabs.update(sender.tab.id, { url: m.url });
    return true;
  },
  // From the panel ({tabId}) or the widget (its own tab).
  "tab:openSite": (m, sender) => openSite(m.site, m.tabId !== undefined ? m.tabId : sender.tab && sender.tab.id),
  "i18n:messages": (m) => I.loadMessages(m.code),
  "i18n:languages": () => I.listLanguages(),
};

// What the UI renders for one tab: the guide (the same in every tab), how it finished last
// time, and what THIS tab shows (its guideView).
async function guideStateFor(tabId) {
  const keys = [GUIDE, "guideLast"].concat(tabId === undefined || tabId === null ? [] : [viewKey(tabId)]);
  const s = await chrome.storage.session.get(keys);
  return { guide: S.isGuide(s[GUIDE]) ? s[GUIDE] : null, last: s.guideLast || null, view: s[viewKey(tabId)] || null };
}

// The widget's styles, read from the extension's files (they are not web-accessible).
let uiCssText = null;
async function uiCss() {
  if (uiCssText === null) {
    const texts = await Promise.all(["ui.css", "widget.css"].map(async (file) => (await fetch(chrome.runtime.getURL(file))).text()));
    uiCssText = texts.join("\n");
  }
  return { css: uiCssText };
}

// The off-screen arrow's styles (content.js puts them in the arrow's shadow root).
let arrowCssCache = null;
async function arrowCssText() {
  if (arrowCssCache === null) arrowCssCache = await (await fetch(chrome.runtime.getURL("arrow.css"))).text();
  return { css: arrowCssCache };
}

// The pop-up translation overlay's styles (content.js puts them in its shadow root).
let translationCssCache = null;
async function translationCssText() {
  if (translationCssCache === null) translationCssCache = await (await fetch(chrome.runtime.getURL("translation.css"))).text();
  return { css: translationCssCache };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = HANDLERS[msg && msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then((data) => sendResponse({ ok: true, data }),
          (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
  return true; // keep the channel open for the async answer
});
