// The guide UI: search box with suggestions → top results → click path (breadcrumbs, Korean +
// English) → "Show me on this page" / Stop / Open → status line → Settings.
// ONE implementation, mounted in two places:
//   * the side panel (popup.html / popup.js)
//   * the floating widget's FULL view (widget.js, inside a closed Shadow DOM on Sejong pages)
// It never reads the page. It only renders the guide state that background.js (the single
// writer of chrome.storage.session) keeps, and sends messages; the adapter says how:
//   adapter = {
//     send(msg)      → answer data (throws on {ok:false})
//     getState()     → {guide, last, view} for the tab this UI is about
//     tabId()        → that tab's id (undefined: background uses the sender's tab)
//     site()         → the Sejong site that tab is on ("portal", "library", ...) or null
//     openUrl(url)   → navigate that tab
//     onGuideStarted() optional: the widget switches to its compact view
//   }
// All text comes from SejongI18n (_locales/*/messages.json); menu names stay Korean + English.
// Internal fields (selectors, mobile_path_note, ids, site codes) are never shown.
// The click path starts where the student is (S.trimRouteForSite): on the library site, a guide
// to a library page does not send them back to the portal first.
// Answer card: some questions need a short explanation before any result ("seat reservation":
// reading-room seats are issued at the kiosks, not booked online). background.js matches the
// question against data/answers.json; the card shows above the results with one button per
// item that does exist (free seats, room booking). Its text is in messages.json.
// Calendar card: "when does spring semester start", "수강신청 언제", "qishki ta'til qachon" get the
// dates from the SJPT academic calendar (backend GET /calendar, with the user's local date):
// up to 3 rows, a note, "Show me where" (the 학사일정 page) and the page the dates are about.
// Menu results stay below both cards.
// Recent: while the search box is empty, the last 5 pages a guide reached (background.js keeps
// them with lru.js: id + name only). One click shows that page's click path again.
// "Did you mean …?": for a query with a typo ("gardes"), the backend's correction (GET
// /did_you_mean) shows above the results; clicking it searches for the corrected text.
(function (root) {
  "use strict";

  const S = root.SejongShared;
  const I = root.SejongI18n;
  const CONFIG = root.SEJONG_CONFIG;
  const t = (key, subs) => I.t(key, subs);
  const C = root.SejongContext; // chrome.* calls that survive an extension reload (context.js)

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }

  function renderCrumbs(ol, route, highlightIndex, doneBefore, context) {
    ol.replaceChildren(...S.crumbsModel(route, highlightIndex, doneBefore, context).map((c) =>
      el("li", { class: c.state },
        el("span", { class: "crumb" }, el("span", { text: c.ko }), c.en ? el("span", { class: "en", text: c.en }) : null))));
  }

  function mount(container, adapter) {
    // ---- model: survives a rebuild (UI language change)
    // path: the full route from the backend (from portal.root); shown and started trimmed to the
    // tab's site. notice: "You are already in the Library" + the better result it offers.
    const model = { query: "", results: null, chosen: -1, searching: false, path: [], targetId: null, error: "", notice: null, answer: null, calendar: null, didYouMean: null, recent: [] };
    let calendarToken = 0; // bumped by every calendar card change (setCalendar)
    let searchToken = 0;   // bumped by every search and every clear: older answers are dropped
    const settings = { keepEnglish: true, translatePopups: true, display: "widget", uiLanguage: "auto" };
    let languages = [];
    let parts = null;
    let destroyed = false;

    function showError(error) {
      model.error = t("backend_error", [error.message, CONFIG.BACKEND_URL]);
      parts.error.hidden = false;
      parts.error.textContent = model.error;
    }

    // ---------------------------------------------------------------- build (all text here)

    function build() {
      const q = el("input", { class: "q", type: "search", autocomplete: "off", placeholder: t("search_placeholder"),
        "aria-label": t("search_label") });
      q.value = model.query;
      const suggestions = el("ul", { class: "suggestions", hidden: true });
      const results = el("ol", { class: "results" });
      const didYouMean = el("p", { class: "did-you-mean", hidden: true });
      const recentList = el("ol", { class: "results recent-list" });
      const recent = el("section", { class: "recent", hidden: true, "aria-label": t("recent_title") },
        el("h3", { text: t("recent_title") }), recentList);
      const crumbs = el("ol", { class: "crumbs" });
      const start = el("button", { class: "primary", text: t("show_me") });
      const open = el("button", { hidden: true });
      const stop = el("button", { text: t("stop") });
      const dates = el("button", { hidden: true, text: t("hint_see_dates") }); // a finished guide's hint: its calendar card
      const status = el("p", { class: "muted status", "aria-live": "polite" });
      const noticeText = el("span");
      const noticeButton = el("button", { class: "primary" });
      const notice = el("div", { class: "banner notice", hidden: true }, noticeText, el("div", { class: "row" }, noticeButton));
      const answerText = el("p");
      const answerButtons = el("div", { class: "row" });
      const answer = el("div", { class: "banner notice answer", hidden: true }, answerText, answerButtons);
      const calendarNote = el("p", { class: "cal-note" });
      const calendarRows = el("ul", { class: "cal-rows" });
      const calendarButtons = el("div", { class: "row" });
      const calendar = el("section", { class: "calendar", hidden: true, "aria-label": t("calendar_title") },
        el("h3", { text: t("calendar_title") }), calendarNote, calendarRows, calendarButtons,
        el("p", { class: "muted cal-source", text: t("calendar_source") }));
      const route = el("div", { class: "route", hidden: true },
        el("h3", { text: t("click_path") }), crumbs, el("div", { class: "row" }, start, open, stop), status, el("div", { class: "row" }, dates));
      const error = el("p", { class: "banner", hidden: !model.error, text: model.error });

      const checkbox = (key, label) => {
        const input = el("input", { type: "checkbox" });
        input.checked = settings[key] !== false;
        input.addEventListener("change", () => C.storageSet({ [key]: input.checked }));
        return el("label", {}, input, " " + label);
      };
      const select = (key, options, label) => {
        const input = el("select", { "aria-label": label },
          ...options.map(([value, text]) => el("option", { value, text, selected: settings[key] === value })));
        input.addEventListener("change", () => C.storageSet({ [key]: input.value }));
        return el("label", {}, label + " ", input);
      };
      const displayHint = el("p", { class: "muted", text: settings.display === "panel" ? t("display_panel_hint") : t("display_widget_hint") });
      const settingsBox = el("details", { class: "settings" },
        el("summary", { text: t("settings") }),
        checkbox("keepEnglish", t("setting_keep_english")),
        checkbox("translatePopups", t("setting_translate_popups")),
        el("p", { class: "muted", text: t("settings_reload_note") }),
        select("display", [["widget", t("display_widget")], ["panel", t("display_panel")]], t("setting_display")),
        displayHint,
        select("uiLanguage", [["auto", t("ui_language_auto")], ...languages.map((l) => [l.code, l.name])], t("setting_ui_language")));

      container.replaceChildren(error, el("div", { class: "search-box" }, q, suggestions), recent, didYouMean, calendar, answer, results, notice, route, settingsBox);
      parts = { q, suggestions, results, didYouMean, recent, recentList, route, crumbs, start, open, stop, dates, status, error, notice, noticeText, noticeButton, answer, answerText, answerButtons,
        calendar, calendarNote, calendarRows, calendarButtons };
      wire();
      renderCalendar();
      renderAnswer();
      renderDidYouMean();
      renderRecent();
      renderResults();
      renderNotice();
      renderGuide();
    }

    // ---------------------------------------------------------------- suggestions

    let suggestTimer = null;
    let suggestToken = 0;
    let active = -1;
    function hideSuggestions() { parts.suggestions.hidden = true; active = -1; }

    async function updateSuggestions() {
      const prefix = parts.q.value.trim();
      const token = ++suggestToken;
      if (!prefix) return hideSuggestions();
      try {
        const list = await adapter.send({ type: "api:suggest", prefix });
        if (token !== suggestToken || destroyed) return; // a newer keystroke already answered
        parts.suggestions.replaceChildren(...list.map((text) => {
          const li = el("li", { text });
          li.addEventListener("mousedown", (e) => {
            e.preventDefault();
            parts.q.value = text;
            hideSuggestions();
            runSearch(text);
          });
          return li;
        }));
        parts.suggestions.hidden = list.length === 0;
        active = -1;
      } catch (e) {
        showError(e);
      }
    }

    function wire() {
      const { q } = parts;
      q.addEventListener("input", () => {
        if (!q.value) return clearSearch(); // the box's × (or everything deleted): the empty state
        model.query = q.value;
        closeCalendar(); // typing a new question: the old card goes
        renderRecent();
        clearTimeout(suggestTimer);
        suggestTimer = setTimeout(updateSuggestions, 150);
      });
      q.addEventListener("keydown", (e) => {
        const items = [...parts.suggestions.children];
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !parts.suggestions.hidden && items.length) {
          e.preventDefault();
          active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items.forEach((li, i) => li.classList.toggle("active", i === active));
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          if (active >= 0 && items[active]) q.value = items[active].textContent;
          hideSuggestions();
          runSearch(q.value);
        }
        if (e.key === "Escape") {
          e.preventDefault(); // we clear the box ourselves, once
          q.value = "";
          clearSearch();
        }
      });
      q.addEventListener("blur", () => setTimeout(() => !destroyed && hideSuggestions(), 100));

      parts.start.addEventListener("click", async () => {
        if (model.path.length < 2) return;
        const path = S.trimRouteForSite(model.path, await adapter.site()); // start where the student is
        try {
          await adapter.send({ type: "guide:start", tabId: await adapter.tabId(), path, targetId: model.targetId });
        } catch (e) {
          parts.status.textContent = t("cannot_guide", [e.message]);
          return;
        }
        if (adapter.onGuideStarted) adapter.onGuideStarted();
        renderGuide();
      });
      parts.stop.addEventListener("click", async () => {
        await adapter.send({ type: "guide:stop" }).catch(() => {});
        renderGuide();
      });
    }

    // ---------------------------------------------------------------- results and route

    // Esc or the box's ×: no query, results, cards or click path; the Recent list shows again.
    // A running guide stays (renderGuide shows it). A search still on its way is dropped.
    function clearSearch() {
      searchToken++;
      clearTimeout(suggestTimer);
      hideSuggestions();
      Object.assign(model, S.clearedSearch());
      setCalendar(null);
      renderRecent();
      renderAnswer();
      renderDidYouMean();
      renderResults();
      renderNotice();
      renderGuide();
    }

    async function runSearch(text) {
      if (!text.trim()) return;
      const search = ++searchToken;
      model.query = text;
      model.searching = true;
      model.results = null;
      model.answer = null;
      model.didYouMean = null;
      parts.route.hidden = true;
      renderRecent();
      const token = setCalendar(null);
      renderAnswer();
      renderDidYouMean();
      renderResults();
      const correction = adapter.send({ type: "api:didYouMean", query: text }).catch(() => null);
      const answer = adapter.send({ type: "ui:answer", query: text }).catch(() => null);
      const calendar = adapter.send({ type: "api:calendar", query: text, today: S.localISODate(new Date()) }).catch(() => null);
      let results, failure = null;
      try {
        results = await adapter.send({ type: "api:search", query: text, k: CONFIG.SEARCH_K });
      } catch (e) {
        results = [];
        failure = e;
      }
      const found = { answer: await answer, card: await calendar, didYouMean: await correction };
      if (destroyed || search !== searchToken) return; // cleared (Esc, ×) or a newer search meanwhile
      model.results = results;
      if (failure) showError(failure);
      else { model.error = ""; parts.error.hidden = true; }
      model.answer = found.answer;
      const card = found.card;
      model.didYouMean = found.didYouMean;
      model.searching = false;
      if (token === calendarToken) setCalendar(card); // unless the card was closed or replaced meanwhile
      renderAnswer();
      renderDidYouMean();
      renderResults();
      // Show the path of the best result right away, unless a card answers first.
      if (model.results.length && !model.answer && !model.calendar) choose(0);
    }

    // Recent pages: only while the search box is empty (and no search is running).
    async function loadRecent() {
      try { model.recent = await adapter.send({ type: "ui:recent" }); } catch (e) { model.recent = []; }
      if (!destroyed && parts) renderRecent();
    }

    function renderRecent() {
      const show = !parts.q.value.trim() && !model.searching && model.recent.length > 0;
      parts.recent.hidden = !show;
      if (!show) return;
      parts.recentList.replaceChildren(...model.recent.map((item) => {
        const english = S.englishName(item);
        const li = el("li", {},
          el("div", { class: "ko", text: item.name_ko || english }),
          english && item.name_ko ? el("div", { text: english }) : null,
          el("div", { class: "meta" }, el("span", { class: "site", text: S.siteName(item.site, t) })));
        li.addEventListener("click", () => showItem(item));
        return li;
      }));
    }

    // "Did you mean grades?": the corrected text is a link; a click searches for it.
    function renderDidYouMean() {
      const fix = model.didYouMean;
      parts.didYouMean.hidden = !fix;
      if (!fix) return parts.didYouMean.replaceChildren();
      const link = el("button", { class: "link", text: fix });
      link.addEventListener("click", () => {
        parts.q.value = fix;
        hideSuggestions();
        runSearch(fix);
      });
      const [before, , after] = S.didYouMeanParts(fix, t);
      parts.didYouMean.replaceChildren(before, link, after);
    }

    // The calendar card: dates as text only (titles from the calendar, formats from messages.json).
    function renderCalendar() {
      const c = model.calendar;
      parts.calendar.hidden = !c;
      if (!c) return;
      parts.calendarNote.hidden = !c.note;
      parts.calendarNote.textContent = c.note ? t(c.note) : "";
      parts.calendarRows.replaceChildren(...c.rows.map((row) => {
        const r = S.calendarRow(row, t);
        return el("li", { class: row.status },
          el("div", { class: "ko", text: r.ko }), r.en ? el("div", { class: "en", text: r.en }) : null,
          el("div", { class: "cal-dates" }, r.dates, r.mark ? el("span", { class: "cal-mark", text: " " + r.mark }) : null));
      }));
      parts.calendarButtons.replaceChildren(...c.buttons.map((b, i) => {
        const button = el("button", { class: i === 0 ? "primary" : "",
          text: b.label === "calendar_show_page" ? t("calendar_show_page", [S.nameOf(b.item)]) : t("calendar_show_where") });
        button.addEventListener("click", () => {
          model.chosen = model.results ? model.results.findIndex((r) => r.id === b.item.id) : -1;
          renderResults();
          showItem(b.item);
        });
        return button;
      }));
    }

    function renderAnswer() {
      const a = model.answer;
      parts.answer.hidden = !a;
      if (!a) return;
      parts.answerText.textContent = t(a.message);
      parts.answerButtons.replaceChildren(...a.actions.map((action) => {
        const button = el("button", { text: t(action.label) });
        button.addEventListener("click", () => {
          model.chosen = model.results ? model.results.findIndex((r) => r.id === action.item.id) : -1;
          renderResults();
          showItem(action.item);
        });
        return button;
      }));
    }

    function renderResults() {
      const ol = parts.results;
      if (model.searching) return ol.replaceChildren(el("li", { class: "muted", text: t("searching") }));
      if (model.results === null) return ol.replaceChildren();
      if (!model.results.length) {
        // "No Sejong page found for …", unless an error, "Did you mean …?" or a card already says something
        const text = model.error || model.answer || model.calendar ? "" : S.emptyResultsText(model.query, model.didYouMean, t);
        return ol.replaceChildren(text ? el("li", { class: "muted", text }) : "");
      }
      ol.replaceChildren(...model.results.map((item, i) => {
        const english = S.englishName(item);
        const li = el("li", { class: i === model.chosen ? "chosen" : "" },
          el("div", { class: "ko", text: item.name_ko || english }),
          english && item.name_ko ? el("div", { text: english }) : null,
          el("div", { class: "meta" }, el("span", { class: "site", text: S.siteName(item.site, t) }),
            el("span", { text: t("score", [item.score.toFixed(2)]) })));
        li.addEventListener("click", () => choose(i));
        return li;
      }));
    }

    async function choose(i) {
      model.chosen = i;
      renderResults();
      await showItem(model.results[i]);
    }

    // An entry link into the site the student is already on (portal.library while on the
    // library site): say so, and offer the best result that is ON this site instead.
    async function offerInsteadOfEntry(item, site) {
      let better = null;
      try {
        const wider = await adapter.send({ type: "api:search", query: model.query, k: 20 });
        better = wider.find((r) => r.site === site && r.kind !== "entry") || null;
      } catch (e) { /* keep the message without an offer */ }
      if (destroyed) return;
      model.notice = { text: t("already_on_site", [S.siteName(site, t, true)]), better };
      renderNotice();
    }

    function renderNotice() {
      const n = model.notice;
      parts.notice.hidden = !n;
      if (!n) return;
      parts.noticeText.textContent = n.text;
      parts.noticeButton.hidden = !n.better;
      if (n.better) {
        parts.noticeButton.textContent = t("show_instead", [S.bothNames(n.better)]);
        parts.noticeButton.onclick = () => {
          model.notice = null;
          renderNotice();
          if (!model.results.some((r) => r.id === n.better.id)) model.results = [n.better, ...model.results];
          model.chosen = model.results.findIndex((r) => r.id === n.better.id);
          renderResults();
          showItem(n.better);
        };
      }
    }

    async function showItem(item) {
      model.notice = null;
      renderNotice();
      const site = await adapter.site();
      if (S.entryOnSite(item, site)) {
        model.path = [];
        model.targetId = null;
        parts.route.hidden = true;
        return offerInsteadOfEntry(item, site);
      }
      try {
        // route() returns the full items: names for the breadcrumbs, selectors/names for the guide
        model.path = await adapter.send({ type: "api:route", from: CONFIG.ROOT_ID, to: item.id });
        model.targetId = item.id;
        renderGuide();
      } catch (e) {
        showError(e);
      }
    }

    // The step is on another Sejong site: "Open Portal" (background reuses an open tab of it).
    function offerSite(site) {
      parts.open.hidden = false;
      parts.open.textContent = t("open_site", [S.siteName(site, t)]);
      parts.open.onclick = async () => {
        try { await adapter.send({ type: "tab:openSite", site, tabId: await adapter.tabId() }); } catch (e) { showError(e); }
      };
    }

    function offerOpen(route) {
      // Nothing from the path is visible here: offer the deepest step that has a URL.
      const withUrl = [...route].reverse().find((s) => s.url);
      if (!withUrl) return;
      parts.open.hidden = false;
      parts.open.textContent = t("open_item", [S.nameOf(withUrl)]);
      parts.open.onclick = async () => {
        await adapter.openUrl(withUrl.url); // the guide continues on the new page by itself
        parts.open.hidden = true;
      };
    }

    // ---------------------------------------------------------------- guide (state lives in storage)

    let renderToken = 0;
    async function renderGuide() {
      const token = ++renderToken;
      let state;
      try { state = await adapter.getState(); } catch (e) { return; }
      if (token !== renderToken || destroyed || !parts) return; // a newer render is on its way
      const { guide, last, view } = state || {};
      if (guide && !model.targetId) { // just opened: restore the running guide
        model.path = guide.route;
        model.targetId = guide.targetId;
      }
      parts.open.hidden = true;
      parts.dates.hidden = true;
      if (!model.path.length) { parts.route.hidden = true; return; }
      parts.route.hidden = false;

      const following = !!guide && guide.targetId === model.targetId;
      parts.start.hidden = following;
      parts.stop.hidden = !following;
      if (following) {
        const info = S.guideStatus(guide, view);
        renderCrumbs(parts.crumbs, guide.route, info.index, guide.step, guide.context);
        parts.status.textContent = S.guideMessage(guide, info, t);
        if (info.kind === "other-site") offerSite(guide.route[info.index].site);
        else if (info.kind === "missing" || info.kind === "other-tab") offerOpen(guide.route);
        return;
      }
      const site = await adapter.site();
      if (token !== renderToken || destroyed) return; // a newer render started while we asked
      renderCrumbs(parts.crumbs, S.trimRouteForSite(model.path, site));
      parts.status.textContent = S.idleMessage(model.path, model.targetId, guide, last, t);
      const topic = last && last.targetId === model.targetId && !guide ? S.hintCalendarTopic(last) : null;
      parts.dates.hidden = !topic;
      parts.dates.onclick = topic ? () => showCalendarTopic(topic) : null;
    }

    // A hint's "See dates" (data/hints.json calendar_topic): that topic's calendar card, looked up
    // exactly by the backend (GET /calendar?topic=…), shown where the search's card goes.
    async function showCalendarTopic(topic) {
      const token = ++calendarToken;
      let card = null;
      try {
        card = await adapter.send({ type: "api:calendarTopic", topic, today: S.localISODate(new Date()) });
      } catch (e) {
        showError(e);
      }
      if (destroyed || !parts || token !== calendarToken) return; // closed or replaced meanwhile
      setCalendar(card, topic);
      if (model.calendar && parts.calendar.scrollIntoView) parts.calendar.scrollIntoView({ block: "nearest" });
    }

    // Every change of the calendar card goes through here. adapter.onCalendarChange (the widget)
    // hears which topic's card is open now, or null (closed, or a search's card), so its
    // "Coming up" item drops its highlight. → the new token: a later change makes it stale.
    function setCalendar(card, topic) {
      model.calendar = card || null;
      if (parts) renderCalendar();
      if (adapter.onCalendarChange) adapter.onCalendarChange(model.calendar && topic ? topic : null);
      return ++calendarToken;
    }
    function closeCalendar() {
      setCalendar(null);
    }

    // ---------------------------------------------------------------- settings and language

    const onSettings = (changes, area) => {
      if (area !== "local" || destroyed) return;
      if (changes.recentPages) loadRecent();
      let rebuild = false;
      for (const key of Object.keys(settings)) {
        if (changes[key] && key !== "uiLanguage") { settings[key] = changes[key].newValue; rebuild = true; }
      }
      if (rebuild) build();
    };
    const offSettings = C.onStorageChanged(onSettings);
    I.onChange(() => { if (!destroyed) { settings.uiLanguage = I.language(); build(); } });

    (async () => {
      const stored = await C.storageGet(Object.keys(settings));
      settings.keepEnglish = stored.keepEnglish !== false;
      settings.translatePopups = stored.translatePopups !== false;
      settings.display = stored.display === "panel" ? "panel" : "widget";
      settings.uiLanguage = stored.uiLanguage || "auto";
      languages = await I.listLanguages().catch(() => []);
      if (!destroyed) build();
    })();

    build();
    loadRecent();
    adapter.send({ type: "api:health" }).catch((e) => !destroyed && showError(e));

    return {
      refresh: () => renderGuide(),
      showCalendarTopic: (topic) => showCalendarTopic(topic),
      closeCalendar: () => closeCalendar(),
      focus: () => parts && parts.q.focus(),
      destroy: () => {
        destroyed = true;
        offSettings();
        container.replaceChildren();
      },
    };
  }

  root.SejongUI = Object.freeze({ mount, renderCrumbs, el });
})(globalThis);
