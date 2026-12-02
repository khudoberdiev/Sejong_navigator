// The floating in-page widget: the default UI (Settings → Display → "Side panel" switches back).
// content.js creates it in the TOP frame of Sejong pages only. Three views, like Zoom:
//   mini     a small "—" pill; click it to expand
//   compact  only the click path (current step orange, done steps struck through) + Stop
//   full     everything the side panel's Search tab has (ui.js): search, results, path, status, Settings
// × (header; on the pill: on hover) closes it on EVERY Sejong tab and stops a running guide, so
// no frame or arrow is left. background.js saves widgetHidden; the toolbar icon brings it back.
// Rules:
//   * a CLOSED Shadow DOM: the site's CSS cannot reach in, ours cannot leak out. The host is
//     position:fixed, so the page never resizes or shifts. z-index one below the highlight frame.
//   * draggable by its header (the pill: by itself); position and view are saved in
//     chrome.storage.local (widgetPos, widgetMode), shared by all tabs; kept inside the viewport.
//   * never covers the highlighted element: content.js reports the frame's box (setTarget) and
//     the widget moves to another corner while they would overlap (S.placeWidget).
//   * renders guide state only (background.js is the single writer of chrome.storage.session)
//     and sends messages. It never reads page content.
//   * deadline badge (compact and full views): the next academic-calendar dates from the backend
//     (GET /upcoming, only today's date is sent), e.g. "Course registration: in 1 day". A click
//     opens the full view with that date's calendar card. The "Coming up" header folds the list
//     into one line with the nearest date (S.upcomingView); collapsed by default, the choice is
//     saved in chrome.storage.local (upcomingCollapsed) for every tab.
(function (root) {
  "use strict";

  const S = root.SejongShared;
  const I = root.SejongI18n;
  const UI = root.SejongUI;
  const t = (key, subs) => I.t(key, subs);
  const C = root.SejongContext; // chrome.* calls that survive an extension reload (context.js)
  const HOST_TAG = "sejong-nav-widget";
  const Z_INDEX = "2147483646"; // the highlight frame (content.css) is 2147483647: always on top
  const DRAG_THRESHOLD = 4;     // px: less is a click

  async function send(message) {
    const answer = await C.send(message); // null when the extension was reloaded: never throws on its own
    if (!answer || !answer.ok) throw new Error(answer ? answer.error : C.alive() ? t("no_answer") : "extension reloaded");
    return answer.data;
  }

  function setImportant(node, props) {
    for (const [name, value] of Object.entries(props)) node.style.setProperty(name, value, "important");
  }

  // site: the Sejong site this page is on (content.js knows it from the host name).
  function create(site) {
    const host = document.createElement(HOST_TAG);
    setImportant(host, {
      all: "initial", position: "fixed", "z-index": Z_INDEX, left: "0px", top: "0px",
      display: "block", visibility: "hidden", // shown once the styles are in
    });
    const shadow = host.attachShadow({ mode: "closed" });
    // Keep our clicks and keys to ourselves: site handlers on document (close-menu-on-click,
    // keyboard shortcuts) must not react to typing in the search box or clicking a button.
    for (const type of ["click", "mousedown", "mouseup", "pointerdown", "pointerup", "keydown", "keyup", "keypress", "input"]) {
      host.addEventListener(type, (e) => e.stopPropagation());
    }

    const style = document.createElement("style");
    const pill = UI.el("button", { class: "sn-pill", text: "—" });
    const title = UI.el("span", { class: "sn-title" });
    const collapse = UI.el("button", { class: "icon sn-collapse", text: "–" });
    const expand = UI.el("button", { class: "icon sn-expand", text: "+" });
    const close = UI.el("button", { class: "icon sn-close", text: "×" });
    const closePill = UI.el("button", { class: "sn-pill-close", text: "×" });
    const head = UI.el("header", { class: "sn-head" }, title, UI.el("span", { class: "sn-buttons" }, collapse, expand, close));
    const compactCrumbs = UI.el("ol", { class: "crumbs" });
    const compactEmpty = UI.el("p", { class: "muted" });
    const compactStop = UI.el("button", {});
    const compactDates = UI.el("button", { hidden: true }); // a finished guide's hint: "See dates"
    const compactStatus = UI.el("p", { class: "muted status", "aria-live": "polite", hidden: true });
    const compact = UI.el("div", { class: "sn-compact" }, compactCrumbs, compactStatus, compactEmpty, UI.el("div", { class: "row" }, compactStop, compactDates));
    const full = UI.el("div", { class: "sn-full" });
    // "Coming up": a ▶/▼ header like Settings' <summary>; the list folds into a one-line summary
    const deadlineArrow = UI.el("span", { class: "sn-deadline-arrow", "aria-hidden": "true" });
    const deadlineHeading = UI.el("span", { class: "sn-deadline-heading" });
    const deadlineToggle = UI.el("button", { type: "button", class: "sn-deadline-toggle", "aria-expanded": "false", "aria-controls": "sn-deadline-body" },
      deadlineArrow, deadlineHeading);
    const deadlineList = UI.el("ul", { class: "sn-deadline-list" });
    const deadlineBody = UI.el("div", { class: "sn-deadline-body", id: "sn-deadline-body" }, UI.el("div", { class: "sn-deadline-clip" }, deadlineList));
    const deadlines = UI.el("section", { class: "sn-deadlines", hidden: true, "data-collapsed": "true" }, deadlineToggle, deadlineBody);
    const card = UI.el("div", { class: "sn-card" }, head, deadlines, compact, full);
    const box = UI.el("div", { class: "sn-widget" }, pill, closePill, card);
    shadow.append(style, box);
    document.documentElement.append(host);

    let mode = S.DEFAULT_WIDGET_MODE;
    let home = null;     // {x, y} chosen by the user
    let target = null;   // the highlight frame's box, or null
    let dragging = null;
    let destroyed = false;
    let openDeadline = null; // the "Coming up" item whose calendar card is open: { id, topic }

    const tabIdPromise = send({ type: "ui:tabId" }).catch(() => undefined);
    const adapter = {
      send,
      getState: () => send({ type: "ui:state" }),
      tabId: () => tabIdPromise,
      site: async () => site || null,
      openUrl: (url) => send({ type: "tab:open", url }),
      onGuideStarted: () => setMode("compact"),
      // The card closed (typing, a search, the item clicked again) or shows something else: no highlight.
      onCalendarChange: (topic) => {
        if (!openDeadline || topic === openDeadline.topic) return;
        openDeadline = null;
        renderDeadlines();
      },
    };
    const ui = UI.mount(full, adapter);

    // ---------------------------------------------------------------- text

    function applyText() {
      title.textContent = t("ext_name");
      pill.title = t("widget_expand");
      pill.setAttribute("aria-label", t("widget_expand"));
      collapse.title = mode === "full" ? t("widget_to_compact") : t("widget_to_mini");
      collapse.setAttribute("aria-label", collapse.title);
      expand.title = t("widget_to_full");
      expand.setAttribute("aria-label", expand.title);
      head.title = t("widget_drag");
      for (const button of [close, closePill]) {
        button.title = t("close");
        button.setAttribute("aria-label", t("close"));
      }
      renderDeadlines();
      compactStop.textContent = t("stop");
      compactDates.textContent = t("hint_see_dates");
      compactEmpty.textContent = t("no_guide_running");
    }

    // ---------------------------------------------------------------- compact view

    async function renderCompact() {
      let state = null;
      try { state = await adapter.getState(); } catch (e) { /* worker asleep or reloading */ }
      if (destroyed) return;
      const guide = state && S.isGuide(state.guide) ? state.guide : null;
      compactEmpty.hidden = !!guide;
      // After a guide ends: "Done: …" plus what to do next where the guide cannot follow (libseat).
      compactEmpty.textContent = (state && S.finishedMessage(state.last, t)) || t("no_guide_running");
      compactStop.hidden = !guide;
      const topic = guide || !state ? null : S.hintCalendarTopic(state.last);
      compactDates.hidden = !topic;
      compactDates.dataset.topic = topic || "";
      compactCrumbs.hidden = !guide;
      if (guide) {
        const info = S.guideStatus(guide, state.view);
        UI.renderCrumbs(compactCrumbs, guide.route, info.index, guide.step, guide.context);
        // The status line too when something needs saying ("Can't find …", another site, reload)
        const say = ["missing", "other-site", "reload", "kor-only", "other-tab"].indexOf(info.kind) >= 0;
        compactStatus.hidden = !say;
        compactStatus.textContent = say ? S.guideMessage(guide, info, t) : "";
      } else {
        compactStatus.hidden = true;
      }
      place();
    }
    compactStop.addEventListener("click", () => send({ type: "guide:stop" }).catch(() => {}));
    // "See dates": the full view, with that topic's calendar card
    compactDates.addEventListener("click", () => {
      const topic = compactDates.dataset.topic;
      if (!topic) return;
      setMode("expand");
      ui.showCalendarTopic(topic);
    });

    // ---------------------------------------------------------------- deadline badge

    let deadlineEvents = [];
    let deadlinesCollapsed = S.upcomingCollapsed(undefined); // the stored choice arrives with widgetMode
    async function loadDeadlines() {
      try {
        deadlineEvents = await send({ type: "api:upcoming", today: S.localISODate(new Date()) });
      } catch (e) {
        deadlineEvents = []; // backend down: no badge, the search view shows the error
      }
      if (!destroyed) renderDeadlines();
    }

    function renderDeadlineHeader() {
      const view = S.upcomingView(deadlineEvents, deadlinesCollapsed, t);
      deadlines.hidden = view.hidden;
      deadlines.dataset.collapsed = String(view.collapsed);
      deadlineArrow.textContent = view.collapsed ? "▶" : "▼";
      deadlineHeading.textContent = view.header;
      deadlineToggle.setAttribute("aria-expanded", view.expanded);
      deadlineToggle.title = view.title;
      deadlineBody.inert = view.collapsed; // folded items are out of the tab order
    }

    // A <button>: a click, Enter and Space all toggle it. Saved for every tab and page.
    deadlineToggle.addEventListener("click", () => {
      deadlinesCollapsed = !deadlinesCollapsed;
      renderDeadlineHeader();
      C.storageSet({ [S.UPCOMING_COLLAPSED_KEY]: deadlinesCollapsed });
    });

    function renderDeadlines() {
      renderDeadlineHeader();
      deadlineList.replaceChildren(...deadlineEvents.map((event) => {
        const badge = S.deadlineBadge(event, t);
        const topic = event.related_hint || null;
        const button = UI.el("button", { class: "sn-deadline", title: badge.ko, "aria-label": t("deadline_open_calendar") + ": " + badge.title,
          "aria-expanded": topic ? String(!!openDeadline && openDeadline.id === event.id) : null },
          t("deadline_item", [badge.title, badge.when]));
        // Click: open its card; again: close it; another item: switch to that one.
        button.addEventListener("click", () => {
          const next = S.toggleDeadline(openDeadline ? openDeadline.id : null, topic ? event.id : null);
          if (next.action === "none") { setMode("expand"); return; } // no calendar topic: as before
          openDeadline = next.open === null ? null : { id: next.open, topic };
          if (next.action === "close") {
            ui.closeCalendar();
          } else {
            setMode("expand");
            ui.showCalendarTopic(topic);
          }
          renderDeadlines();
        });
        return UI.el("li", {}, button);
      }));
      place();
    }

    // ---------------------------------------------------------------- mode and position

    function setMode(next, save = true) {
      mode = S.widgetMode(mode, next);
      box.dataset.mode = mode;
      expand.hidden = mode === "full";
      applyText();
      if (save) C.storageSet({ widgetMode: mode });
      place();
    }

    const viewport = () => ({ width: document.documentElement.clientWidth || innerWidth, height: innerHeight });
    const size = () => {
      const r = (mode === "mini" ? pill : card).getBoundingClientRect();
      return { width: Math.ceil(r.width), height: Math.ceil(r.height) };
    };

    function place() {
      if (destroyed || dragging) return;
      const p = S.placeWidget(home, size(), target, viewport());
      setImportant(host, { left: `${p.x}px`, top: `${p.y}px` });
      box.dataset.avoiding = p.avoided ? "true" : "false";
    }

    // Drag by the header (or the pill). A move under DRAG_THRESHOLD px is a click.
    function startDrag(e, handle) {
      if (e.button !== 0 || (handle === head && e.target.closest("button"))) return;
      const r = host.getBoundingClientRect();
      dragging = { handle, id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top, x0: e.clientX, y0: e.clientY, moved: false };
      handle.setPointerCapture(e.pointerId);
    }
    function moveDrag(e) {
      if (!dragging || e.pointerId !== dragging.id) return;
      if (!dragging.moved && Math.hypot(e.clientX - dragging.x0, e.clientY - dragging.y0) < DRAG_THRESHOLD) return;
      dragging.moved = true;
      const p = S.clampWidget({ x: e.clientX - dragging.dx, y: e.clientY - dragging.dy }, size(), viewport());
      setImportant(host, { left: `${p.x}px`, top: `${p.y}px` });
    }
    function endDrag(e) {
      if (!dragging || e.pointerId !== dragging.id) return;
      const { moved, handle } = dragging;
      dragging = null;
      if (moved) {
        const r = host.getBoundingClientRect();
        home = S.clampWidget({ x: r.left, y: r.top }, size(), viewport());
        C.storageSet({ widgetPos: home });
        place(); // dropped onto the highlight: step aside again
      } else if (handle === pill) {
        setMode("expand");
      }
    }
    for (const handle of [head, pill]) {
      handle.addEventListener("pointerdown", (e) => startDrag(e, handle));
      handle.addEventListener("pointermove", moveDrag);
      handle.addEventListener("pointerup", endDrag);
      handle.addEventListener("pointercancel", endDrag);
    }
    collapse.addEventListener("click", () => setMode("collapse"));
    // Hide everywhere + stop the guide (background.js); this tab's widget goes with the storage change.
    for (const button of [close, closePill]) {
      button.addEventListener("pointerdown", (e) => e.stopPropagation()); // not a drag of the pill
      button.addEventListener("click", () => send({ type: "widget:close" }).catch(() => {}));
    }
    expand.addEventListener("click", () => setMode("expand"));

    const onResize = () => requestAnimationFrame(place);
    addEventListener("resize", onResize, { passive: true });
    const sizeWatcher = new ResizeObserver(() => place()); // view switches, results appearing
    sizeWatcher.observe(card);
    sizeWatcher.observe(pill);

    // ---------------------------------------------------------------- state from storage

    const onStorage = (changes, area) => {
      if (destroyed) return;
      if (area === "session" && Object.keys(changes).some((k) => k === "activeGuide" || k === "guideLast" || k.startsWith("guideView:"))) {
        renderCompact();
        ui.refresh();
      }
      if (area === "local" && changes.widgetMode && changes.widgetMode.newValue !== mode) setMode(changes.widgetMode.newValue, false);
      if (area === "local" && changes.widgetPos && !dragging) { home = changes.widgetPos.newValue || null; place(); }
      const folded = area === "local" && changes[S.UPCOMING_COLLAPSED_KEY];
      if (folded && S.upcomingCollapsed(folded.newValue) !== deadlinesCollapsed) {
        deadlinesCollapsed = S.upcomingCollapsed(folded.newValue); // toggled in another tab
        renderDeadlineHeader();
      }
    };
    const offStorage = C.onStorageChanged(onStorage);
    I.onChange(() => { if (!destroyed) { applyText(); place(); } });

    (async () => {
      const [{ css }, stored] = await Promise.all([
        send({ type: "ui:css" }).catch(() => ({ css: "" })),
        C.storageGet(["widgetMode", "widgetPos", S.UPCOMING_COLLAPSED_KEY]),
      ]);
      if (destroyed) return;
      style.textContent = css;
      home = stored.widgetPos || null;
      deadlinesCollapsed = S.upcomingCollapsed(stored[S.UPCOMING_COLLAPSED_KEY]);
      setMode(stored.widgetMode || S.DEFAULT_WIDGET_MODE, false);
      await renderCompact();
      setImportant(host, { visibility: "visible" });
      loadDeadlines();
    })();
    applyText();

    return {
      // The highlight frame's box in viewport px ({left, top, right, bottom}), or null.
      setTarget(rect) {
        target = rect;
        place();
      },
      toggle() { setMode("toggle"); },
      destroy() {
        destroyed = true;
        removeEventListener("resize", onResize);
        sizeWatcher.disconnect();
        offStorage();
        ui.destroy();
        host.remove();
      },
    };
  }

  root.SejongWidget = Object.freeze({ create, HOST_TAG, Z_INDEX });
})(globalThis);
