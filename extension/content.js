// AI-generated — to be rewritten by me
// Runs in every frame (all_frames) of the four Sejong sites. Two features:
//
// RECORDER: reads ONLY navigation menu entries: their label, a CSS selector, the link,
//   and their nesting (parent → child). It never reads page content, form values,
//   tables/grids or anything outside the clicked/scanned menu element, and every label
//   goes through SejongShared.isSafeLabel (no ids, names, e-mails, scores).
//     * scan  – on request: walk the page's menu containers (nav, [role=menu], *menu*, gnb/lnb ...)
//     * click – while recording: each click on a menu-like element is one step of a path
//
// GUIDE: reports which steps of the active route are in this frame, visible or hidden
//   (by selector_desktop / selector_mobile, else by the exact Korean / English site label), and
//   whether the page is in English or Korean mode, and which steps link to the page this frame
//   shows (those are done). Highlights the step background.js picks with an orange frame drawn
//   as an overlay (no label on the page; the step text is in the panel). A target above or below
//   what the student sees (the window, or a scrolling box like the SJPT tree) gets an orange
//   arrow at that edge instead; clicking it scrolls there. The page never scrolls by itself.
//   On every page load it asks background.js for the active guide (kept in
//   chrome.storage.session), so the highlight comes back after navigation and in new tabs.
//   A click on the highlighted element advances the guide to the next step.
//   SJPT (WebSquare): the left menu is a collapsible tree in the main document (its "wframes"
//   are not iframes). Its nodes are found by treenodevalue codes, the same in KOR and ENG mode.
//
// HINT BUTTON (optional extra step): after a guide that ends on a page with a hint whose
//   target_selector is set (data/hints.json), background.js sends "hint:show"; that button gets
//   the same frame/arrow, found by the selector alone. Clicking it ends the extra step.
//
// KEEP-ENGLISH: after every page load (and whenever the menu changes) replaces Korean menu
//   labels that are in the menu map with their English display label (label_en: never a note
//   like "(home)"). The label's whole text is replaced, only where the item's selector matches
//   (generic labels like "더보기" stay alone elsewhere). Hover shows the Korean original.
//   Paused while recording, so recordings keep the real Korean labels.
//
// POP-UP TRANSLATION: only the sites' own pop-ups (dialogs, SJPT WebSquare popups, portal/library
//   modals: S.popupTrigger), never page text, menus or tables. In the frame of the pop-up, its
//   message text (no buttons, nothing hidden: S.popupMessageText) is translated Korean → English
//   ON THIS COMPUTER (Chrome's built-in Translator API; Sejong terms from the glossary are
//   protected first, S.translateWithGlossary; a known message = the phrasebook's sentence at
//   once; no translator = a glossary-only gloss) and shown in
//   our own dark overlay next to the pop-up, while it is open. alert()/confirm() get the English
//   inside the dialog (page_hook.js + dialog_bridge.js, both at document_start). Pop-up text is never sent anywhere or logged.
(() => {
  // One live copy per frame. Injected twice (about:blank frames, or background.js injecting
  // while the manifest's copy is running): the second one stops here. After the extension is
  // reloaded, the copy in an already-open tab is orphaned (its chrome.runtime is gone) and
  // background.js injects a fresh one: the fresh one takes over and stops the orphan.
  const previous = window.__sejongNavigator;
  if (previous && typeof previous.alive === "function" && previous.alive()) return;
  if (previous && typeof previous.shutdown === "function") {
    try { previous.shutdown(); } catch (e) { /* orphan already half gone */ }
  }
  let dead = false;
  const instance = {
    alive: () => !dead && globalThis.SejongContext.alive(),
    shutdown: () => { dead = true; }, // replaced below, once everything it stops exists
  };
  window.__sejongNavigator = instance;

  const S = globalThis.SejongShared;
  const I = globalThis.SejongI18n;
  // Every chrome.* call goes through context.js: after the extension is reloaded this copy is
  // orphaned, and a direct call would throw "Extension context invalidated". C.onDead (below)
  // then removes everything this copy shows and detaches its listeners, silently.
  const C = globalThis.SejongContext;
  const t = (key, subs) => I.t(key, subs);
  const hostname = location.hostname || (self.origin && self.origin !== "null" ? new URL(self.origin).hostname : "");
  const SITE = S.siteForHost(hostname);
  if (!SITE) return;

  // Leftovers in the page from an earlier copy: its highlight frame, and the old design's
  // label bubble and the class it put on the site's element.
  for (const old of document.querySelectorAll("sejong-nav-frame, sejong-nav-arrow, sejong-nav-widget, sejong-nav-translation, #sejong-nav-pointer, #sejong-nav-translation")) old.remove();
  for (const old of document.querySelectorAll(".sejong-nav-highlight")) old.classList.remove("sejong-nav-highlight");

  const ITEM = "li, [role=treeitem], [role=menuitem]";
  const STRONG_CLICKABLE = "a, button, [role=menuitem], [role=treeitem], [role=tab], [role=link], [onclick]";
  const MENU_CONTAINERS = [
    "nav", "[role=navigation]", "[role=menubar]", "[role=menu]", "[role=tree]",
    "[id*=menu i]", "[class*=menu i]", "[id*=nav i]", "[class*=nav i]",
    "[id*=gnb i]", "[class*=gnb i]", "[id*=lnb i]", "[class*=lnb i]", "[id*=snb i]", "[class*=snb i]",
  ].join(",");
  // Never record from these, even when clicked while recording.
  const NEVER = "input, textarea, select, [contenteditable=''], [contenteditable=true], [role=grid], [role=table], [class*=grid i]";
  // Header boxes that show the logged-in user. Skipped by the scan.
  const USER_AREA = "[id*=user i], [class*=user i], [id*=login i], [class*=login i], [id*=profile i], [class*=profile i], [id*=member i], [class*=member i]";
  const MAX_SCAN_PATHS = 600;

  // ---------------------------------------------------------------- menu structure

  // The label of a menu entry. For an <li> it is the li's own text, not its submenu's.
  function labelOf(el) {
    if (!el.matches(ITEM)) return { label: S.cleanLabel(el.textContent), el };
    for (const child of el.children) {
      if (child.matches("ul, ol") || child.querySelector(ITEM)) continue;
      const label = S.cleanLabel(child.textContent);
      if (label) {
        const link = child.matches("a, button") ? child : child.querySelector("a, button") || child;
        return { label, el: link };
      }
    }
    const ownText = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ");
    return { label: S.cleanLabel(ownText), el };
  }

  function linkOf(el) {
    const a = el.closest("a[href]") || (el.querySelector && el.querySelector("a[href]"));
    return a ? S.sanitizeUrl(a.href) : null;
  }

  function isStableId(id) {
    return id && !/\d{3,}/.test(id); // ids like "mf_gen_1234" change between page loads
  }

  function cssSelector(el) {
    const esc = CSS.escape;
    const unique = (sel) => {
      try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
    };
    if (isStableId(el.id) && unique("#" + esc(el.id))) return "#" + esc(el.id);
    for (const attr of ["data-menu-id", "data-menuid", "data-menu", "data-id", "menuid", "menu_id", "data-menu-cd", "data-pgm-id"]) {
      const value = el.getAttribute(attr);
      const sel = value && `${el.localName}[${attr}="${esc(value)}"]`;
      if (sel && unique(sel)) return sel;
    }
    const href = el.localName === "a" && el.getAttribute("href");
    // only when the link carries nothing personal (sanitizing would not change it)
    if (href && href !== "#" && !/^javascript:/i.test(href) && S.sanitizeUrl(el.href) === el.href.split("#")[0]) {
      const sel = `a[href="${esc(href)}"]`;
      if (unique(sel)) return sel;
    }
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement && parts.length < 8; node = node.parentElement) {
      if (isStableId(node.id) && unique("#" + esc(node.id))) {
        parts.unshift("#" + esc(node.id));
        break;
      }
      let part = node.localName;
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
    }
    return parts.join(" > ");
  }

  // [{label, selector, url}] from the top of the menu down to el, following nested li/treeitems.
  function domSteps(el) {
    const own = labelOf(el);
    const steps = [{ label: own.label, selector: cssSelector(own.el), url: linkOf(own.el) }];
    let item = el.closest(ITEM);
    for (let depth = 0; item && depth < 10; depth++) {
      const parentItem = item.parentElement && item.parentElement.closest(ITEM);
      if (!parentItem) break;
      const parentLabel = labelOf(parentItem);
      if (!parentLabel.label) break;
      steps.unshift({ label: parentLabel.label, selector: cssSelector(parentLabel.el), url: linkOf(parentLabel.el) });
      item = parentItem;
    }
    return steps;
  }

  function safe(steps) {
    return steps.length > 0 && steps.every((s) => S.isSafeLabel(s.label));
  }

  // ---------------------------------------------------------------- recorder: scan

  function scanMenus() {
    const containers = [...document.querySelectorAll(MENU_CONTAINERS)]
      .filter((c) => !c.closest(USER_AREA) && !c.closest(NEVER));
    const outermost = containers.filter((c) => !containers.some((o) => o !== c && o.contains(c)));
    const paths = [];
    const seen = new Set();
    for (const container of outermost) {
      for (const el of container.querySelectorAll("a, [role=menuitem], [role=treeitem], li")) {
        if (paths.length >= MAX_SCAN_PATHS) break;
        if (el.closest(NEVER) || el.closest(USER_AREA) || el.closest("td, th")) continue;
        const steps = domSteps(el);
        const key = steps.map((s) => s.label).join(" > ");
        if (!safe(steps) || seen.has(key)) continue;
        seen.add(key);
        paths.push(steps);
      }
    }
    return { site: SITE, paths };
  }

  // ---------------------------------------------------------------- recorder: clicks

  let recording = false;
  const settings = { keepEnglish: true, translatePopups: true }; // both on unless switched off in the popup
  C.storageGet(["recording", "keepEnglish", "translatePopups"]).then((r) => {
    recording = !!r.recording;
    settings.keepEnglish = r.keepEnglish !== false;
    settings.translatePopups = r.translatePopups !== false;
    updateEnglish();
    startPopupWatch();
  });
  C.onStorageChanged((changes, area) => {
    if (area !== "local") return;
    if (changes.recording) recording = !!changes.recording.newValue;
    if (changes.keepEnglish) settings.keepEnglish = changes.keepEnglish.newValue !== false;
    if (changes.translatePopups) {
      settings.translatePopups = changes.translatePopups.newValue !== false;
      scanPopups();
    }
    if (changes.recording || changes.keepEnglish) updateEnglish();
  });

  function flash(el, ok) {
    const cls = ok ? "sejong-rec-ok" : "sejong-rec-skip";
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 700);
  }

  function recordClick(target) {
    if (!(target instanceof Element) || target.closest(NEVER)) return;
    if (target.closest("td, th") && !target.closest(MENU_CONTAINERS)) return; // data tables (grades!)
    const el = target.closest(STRONG_CLICKABLE) || target.closest("li");
    if (!el) return;
    const steps = domSteps(el);
    if (!safe(steps)) {
      flash(el, false);
      return;
    }
    C.send({ type: "rec:click", site: SITE, steps });
    flash(el, true);
  }

  // ---------------------------------------------------------------- guide

  const FRAME_TAG = "sejong-nav-frame"; // the overlay (an unknown tag, so site CSS leaves it alone)
  const ARROW_TAG = "sejong-nav-arrow"; // the off-screen pointer (content.css)
  const ARROW_SIZE = S.ARROW_SIZE; // 56 × 56 (content.css, arrow.css)
  const SVG_NS = "http://www.w3.org/2000/svg";
  let arrowCss = null; // arrow.css, from background.js (content scripts cannot read extension files)
  const WIDGET_TAG = globalThis.SejongWidget.HOST_TAG; // the floating widget (top frame)
  let widget = null;
  let guiding = false;
  let current = null; // {el, frame, index, startedAt}

  // Found or hidden? Judged on the element itself, not on its parent's state (S.judgeVisibility
  // decides; this only reads the page). Off screen is FOUND: below or above the window, or
  // scrolled away inside a scrolling box (the SJPT tree) → the ↑/↓ arrow, never "Can't find".
  // Hidden: display:none anywhere up the tree, visibility:hidden (checkVisibility, Chrome 105+;
  // the extension needs 116), a box under 1×1 px, cut away by an overflow hidden/clip ancestor
  // (a closed height:0 dropdown), or transparent (opacity 0 up the tree) while ON screen: off
  // screen it is found, scroll-reveal sections fade in only when scrolled to.
  // Not used: checkVisibility's contentVisibilityAuto option. It calls an element in an off-screen
  // "content-visibility: auto" section hidden, which is exactly "below the window".
  //   → { shown, scrollers: [the scrolling boxes around it, inner first], reason, culprit }
  //   (reason/culprit: why it is hidden and which element did it, for the console note below)
  function visibility(el) {
    const checkVisible = typeof el.checkVisibility === "function"
      ? el.checkVisibility({ checkVisibilityCSS: true }) : undefined;
    const style = getComputedStyle(el);
    const target = {
      display: style.display, visibility: style.visibility, opacity: parseFloat(style.opacity), position: style.position,
      rect: el.getBoundingClientRect(), checkVisible,
    };
    if (checkVisible === false || style.display === "none") return { shown: false, scrollers: [], reason: "display", culprit: null };
    const nodes = [];
    const ancestors = [];
    for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
      const s = getComputedStyle(node);
      nodes.push(node);
      target.opacity *= parseFloat(s.opacity); // what the student sees: the product up the tree
      ancestors.push({
        overflowX: s.overflowX, overflowY: s.overflowY, position: s.position, transform: s.transform,
        rect: s.overflowX === "visible" && s.overflowY === "visible" ? null : node.getBoundingClientRect(),
        clientWidth: node.clientWidth, clientHeight: node.clientHeight, body: node === document.body,
      });
    }
    const html = getComputedStyle(document.documentElement);
    target.opacity *= parseFloat(html.opacity);
    const v = S.judgeVisibility(target, ancestors, { overflowX: html.overflowX, overflowY: html.overflowY },
      { x: scrollX, y: scrollY }, viewportSize());
    const clip = /^clip:(\d+)$/.exec(v.reason || "");
    return { shown: v.shown, scrollers: v.scrollers.map((k) => nodes[k]), reason: v.reason, culprit: clip ? nodes[Number(clip[1])] : null };
  }

  // A step that IS on the page but is judged hidden: say why in the console, once per step and
  // reason, so a wrong verdict can be checked (tag#id.class of the element that hid it; never text).
  const hiddenNoted = new Set();
  function noteHidden(item, el) {
    const v = visibility(el);
    const key = `${item.id}|${v.reason}`;
    if (v.shown || hiddenNoted.has(key)) return;
    hiddenNoted.add(key);
    const name = (n) => n ? n.localName + (n.id ? "#" + n.id : "") + [...n.classList].map((c) => "." + c).join("") : "";
    console.debug(`[Sejong Navigator] ${item.id}: on the page but hidden (${v.reason}${v.culprit ? " by " + name(v.culprit) : ""})`);
  }

  function isVisible(el) {
    return visibility(el).shown;
  }

  // The element's text as the SITE wrote it: Keep-English may have replaced Korean labels.
  function originalText(el) {
    if (!replaced.size) return el.textContent;
    let text = "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      text += replaced.has(node) ? replaced.get(node) : node.nodeValue;
    }
    return text;
  }

  // Where is this menu item in this frame?  → { el, visible } or null
  //   1. selector_desktop, then selector_mobile: the first VISIBLE match wins, so the layout
  //      decides (the desktop menu is hidden in the mobile layout and the other way round).
  //      When a selector matches several elements, the one labelled name_ko or name_en_site
  //      (its text or title) is picked: S.pickCandidate. Two different links that share a
  //      selector are never confused, in KOR or ENG mode.
  //      A match that exists but is hidden (e.g. a node inside a collapsed SJPT tree branch)
  //      is returned with visible: false: the guide then highlights the nearest visible
  //      parent step instead.
  //   2. Only when the item has no selector at all: an element whose whole text is name_ko
  //      or name_en_site (entities decoded, case and spacing ignored).
  // Items of another site are never looked for (a portal label must not match on SJPT).
  function findElement(item) {
    if (!item || item.site !== SITE) return null;
    const selectors = S.selectorsFor(item);
    if (selectors.length) {
      let hidden = null;
      for (const selector of selectors) {
        let matches = [];
        try { matches = document.querySelectorAll(selector); } catch (e) { continue; } // invalid selector
        const candidates = [...matches].map((el) => ({
          el, text: originalText(el), title: el.getAttribute("title") || "", visible: isVisible(el),
        }));
        const pick = S.pickCandidate(item, candidates);
        if (pick < 0) continue;
        if (candidates[pick].visible) return { el: candidates[pick].el, visible: true };
        hidden = hidden || candidates[pick].el;
      }
      return hidden ? { el: hidden, visible: false } : null;
    }
    const names = S.siteNames(item);
    if (!names.length) return null;
    let best = null;
    let hidden = null;
    for (const el of document.querySelectorAll("a, button, [role=menuitem], [role=treeitem], [role=tab], li, span, div, td")) {
      if (el.textContent.length > 200) continue; // a container, not a label: skip the subtree walk
      if (el.closest(FRAME_TAG) || !names.includes(S.labelKey(originalText(el)))) continue;
      if (!isVisible(el)) {
        hidden = hidden || el;
        continue;
      }
      if (!best || best.contains(el)) best = el; // keep the innermost match
    }
    if (best) return { el: best.closest(STRONG_CLICKABLE) || best, visible: true };
    return hidden ? { el: hidden, visible: false } : null;
  }

  // Is this frame showing the site in English or Korean? Judged from route steps found here
  // whose Korean and English site labels differ: Hangul in the shown label means Korean mode.
  //   → "en" | "ko" | null (unknown)
  function pageLanguage(found) {
    let en = 0;
    let ko = 0;
    for (const { item, el } of found) {
      const english = S.labelKey(item.name_en_site);
      if (!english || S.hasHangul(english) || !S.hasHangul(item.name_ko || "")) continue;
      if (S.hasHangul(originalText(el))) ko++;
      else en++;
    }
    if (en !== ko) return en > ko ? "en" : "ko";
    const lang = (document.documentElement.lang || "").toLowerCase();
    return lang.startsWith("en") ? "en" : lang.startsWith("ko") ? "ko" : null;
  }

  // Does the step's link (on this page) lead to the page this frame shows? Then clicking it would
  // only reload the page: the step is done. "#", "javascript:" and empty hrefs never count.
  function linksHere(el) {
    const a = el.closest("a[href]");
    return !!a && S.isRealLink(a.getAttribute("href")) && S.samePage(a.href, location.href);
  }

  // Can the student click this element? Links, buttons, form controls, [onclick], ARIA widget
  // roles, anything showing the pointer cursor, and WebSquare's tree nodes and top tabs (SJPT:
  // their handlers are attached by script, with no attribute to see). Not clickable: a heading
  // or box such as 좌석 현황 (.seatHeader), or a sub-heading in a mega menu (기타 서비스).
  const CLICKABLE = "a, button, input, select, textarea, label, summary, [onclick], [role=button], [role=link], " +
    "[role=menuitem], [role=treeitem], [role=tab], [role=option], [role=checkbox], [tabindex]:not([tabindex='-1'])";
  const SCRIPTED_CLICKABLE = "[class*=w2treeview], [id*=TreeMenu], [id*=tabTopMenu]"; // WebSquare (SJPT)
  function isClickable(el) {
    if (el.closest(CLICKABLE) || el.closest(SCRIPTED_CLICKABLE)) return true;
    try { return getComputedStyle(el).cursor === "pointer"; } catch (e) { return true; }
  }

  // Which path steps are in this frame. Step 0 (the site root) is skipped.
  //   → { site, lang, visible: [indices on screen], hidden: [indices in the DOM but hidden],
  //       here: [indices whose link points to this very page],
  //       context: [indices found here whose element is not clickable: headings, see isClickable] }
  function probeSteps(path) {
    const visible = [];
    const hidden = [];
    const here = [];
    const context = [];
    const found = [];
    for (let i = 1; i < path.length; i++) {
      const hit = findElement(path[i]);
      if (!hit) continue;
      (hit.visible ? visible : hidden).push(i);
      if (!hit.visible && i === path.length - 1) noteHidden(path[i], hit.el); // the target: why not shown?
      if (hit.visible) found.push({ item: path[i], el: hit.el });
      if (linksHere(hit.el)) here.push(i);
      if (!isClickable(hit.el)) context.push(i);
    }
    return { site: SITE, lang: pageLanguage(found), visible, hidden, here, context };
  }

  // The highlight is an overlay: a fixed-position <sejong-nav-frame> drawn over the target's
  // box (S.frameGeometry: the box + 4 px padding + the 3 px orange border). The site's own
  // elements and styles are never touched, and nothing is drawn outside the frame, so
  // neighbouring menu items stay uncovered. Look: content.css. The step text is only in the panel.
  // A requestAnimationFrame loop keeps the frame on the element through scrolling, resizing,
  // menus opening and other layout changes; it runs only while a frame is shown.
  const VISIBILITY_EVERY = 15; // frames between isVisible() checks (it reads computed styles)

  function setImportant(node, props) {
    for (const [name, value] of Object.entries(props)) node.style.setProperty(name, value, "important");
  }

  function clearPointer() {
    if (!current) return;
    cancelAnimationFrame(current.raf);
    current.frame.remove();
    current.arrow.remove();
    current = null;
    if (widget) widget.setTarget(null);
  }

  const viewportSize = () => ({ width: document.documentElement.clientWidth || innerWidth, height: document.documentElement.clientHeight || innerHeight });

  // Every animation frame: the frame on the target, or (target scrolled away) the arrow at the
  // edge it is behind. Styles are written only when something changed.
  function track() {
    if (!current) return;
    const { el, frame, arrow } = current;
    if (!el.isConnected) { // the site rebuilt its menu: find the step again
      clearPointer();
      if (!dead) C.send({ type: "guide:refresh" });
      return;
    }
    if (current.tick++ % VISIBILITY_EVERY === 0) ({ shown: current.shown, scrollers: current.scrollers } = visibility(el));
    const g = S.frameGeometry(el.getBoundingClientRect());
    const box = { left: g.left, top: g.top, right: g.left + g.width, bottom: g.top + g.height };
    const view = S.visibleArea(viewportSize(), current.scrollers.map((n) => n.getBoundingClientRect()));
    const off = current.shown ? S.offscreenArrow(box, view, ARROW_SIZE) : null;
    const key = !current.shown ? "hidden" : off ? `arrow|${off.dir}|${off.x}|${off.y}` : `${g.left}|${g.top}|${g.width}|${g.height}`;
    if (key !== current.key) {
      current.key = key;
      current.target = !current.shown ? null : off
        ? S.arrowBox(off, ARROW_SIZE) // with its label
        : box;
      if (widget) widget.setTarget(current.target); // the widget keeps clear of the frame or the arrow
      setImportant(frame, current.shown && !off ? {
        display: "block", left: `${g.left}px`, top: `${g.top}px`, width: `${g.width}px`, height: `${g.height}px`,
        "--sejong-glow": String(g.glow),
      } : { display: "none" });
      if (off) {
        if (arrow.dataset.dir !== off.dir) {
          arrow.dataset.dir = off.dir; // arrow.css: points and bounces that way, label on the screen side
          arrow.sejongLabel.textContent = off.dir === "up" ? t("scroll_up") : t("scroll_down");
          arrow.title = off.dir === "up" ? t("arrow_up") : t("arrow_down");
          arrow.setAttribute("aria-label", arrow.title);
        }
        setImportant(arrow, { display: "block", left: `${off.x}px`, top: `${off.y}px` });
      } else {
        setImportant(arrow, { display: "none" });
      }
    }
    current.raf = requestAnimationFrame(track);
  }

  // The arrow: the only part of the guide that takes clicks (pointer-events only on itself).
  // A click scrolls the page, and any scrolling box around the target, to the target.
  function makeArrow() {
    const arrow = document.createElement(ARROW_TAG);
    arrow.setAttribute("role", "button");
    arrow.setAttribute("tabindex", "0");
    setImportant(arrow, { display: "none" });
    // Inside a closed shadow root: <style> (arrow.css), the bouncing box with a ↓ (rotated for ↑)
    // drawn as a thick SVG stroke, and the "Scroll down" / "Scroll up" label.
    const shadow = arrow.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    const box = document.createElement("div");
    box.className = "arrow";
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M12 4v15M5 12.5l7 7 7-7");
    svg.append(path);
    const label = document.createElement("span");
    label.className = "label";
    box.append(svg, label);
    shadow.append(style, box);
    arrow.sejongLabel = label;
    const css = arrowCss || C.send({ type: "ui:arrowCss" }).then((a) => (a && a.ok ? a.data.css : ""));
    Promise.resolve(css).then((text) => { arrowCss = text || arrowCss; style.textContent = text || ""; }).catch(() => {});
    const go = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (current && current.arrow === arrow) current.el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
    };
    arrow.addEventListener("click", go);
    arrow.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") go(e); });
    for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup"]) arrow.addEventListener(type, (e) => e.stopPropagation());
    return arrow;
  }

  // reuse: this step opens another Sejong site in a new tab and a tab of it is already open
  // (background.js knows); a click then focuses that tab instead of opening another one.
  // Never scrolls the page: a target out of view gets the arrow (track).
  // The optional extra step (S.extraStepItem: a hint's button): found by its CSS selector only,
  // the first visible match. Nothing else on the page is read.
  function findBySelector(item) {
    if (!item || item.site !== SITE || !item.selector_desktop) return null;
    let matches = [];
    try { matches = [...document.querySelectorAll(item.selector_desktop)]; } catch (e) { return null; } // invalid selector
    const el = matches.find((m) => !m.closest(FRAME_TAG) && isVisible(m));
    return el ? { el, visible: true } : null;
  }

  function showPointer(path, index, startedAt, reuse) {
    const item = path[index];
    const hit = item && (item.extra ? findBySelector(item) : findElement(item));
    const el = hit && hit.visible ? hit.el : null;
    if (current && current.el === el && current.index === index && current.startedAt === startedAt) {
      current.reuse = !!reuse;
      return; // already shown
    }
    clearPointer();
    if (!el) return;
    const frame = document.createElement(FRAME_TAG);
    frame.setAttribute("aria-hidden", "true");
    frame.dataset.step = `${index}/${path.length - 1}`;
    const arrow = makeArrow();
    document.documentElement.append(frame, arrow);
    current = { el, frame, arrow, index, startedAt, reuse: !!reuse, extra: !!item.extra, tick: 0, shown: true, scrollers: [], key: "", target: null, raf: 0 };
    track();
  }

  // ---------------------------------------------------------------- keep English

  const MENU_LIKE = `${STRONG_CLICKABLE}, li, ${MENU_CONTAINERS}`;
  let labelMap = null;          // Korean label -> English label (bundled menu map + recordings)
  const replaced = new Map();   // text node -> its original Korean text
  const titled = new Set();     // elements we gave a title (the Korean original, on hover)
  let englishTimer = null;
  const englishObserver = new MutationObserver(() => {
    clearTimeout(englishTimer);
    englishTimer = setTimeout(applyEnglish, 300);
  });

  function englishWanted() {
    return settings.keepEnglish && !recording;
  }

  async function updateEnglish() {
    if (!englishWanted()) {
      englishObserver.disconnect();
      restoreEnglish();
      return;
    }
    if (!labelMap) {
      const answer = await C.send({ type: "labels:get" });
      // Korean label (S.labelKey) -> [{en, selectors}] (background.js labelPairs)
      labelMap = new Map((answer && answer.ok ? answer.data : []).map(([ko, entries]) => [S.labelKey(ko), entries]));
    }
    applyEnglish();
    if (document.body) englishObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  const MAX_OWNER_LABEL = 60; // longer text: a container, not one menu label

  function textNodesOf(el) {
    const nodes = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    return nodes;
  }

  function replaceWith(nodes, english, owner, label) {
    const values = S.replaceLabelText(nodes.map((n) => n.nodeValue), english);
    nodes.forEach((n, i) => {
      if (n.nodeValue === values[i]) return;
      replaced.set(n, n.nodeValue);
      n.nodeValue = values[i];
    });
    if (!owner.hasAttribute("title")) {
      owner.setAttribute("title", label);
      owner.dataset.sejongTitle = "1";
      titled.add(owner);
    }
  }

  // Only inside menu-like elements, only a known Korean label, and only its WHOLE text: the
  // label of a clickable element (all its text nodes: the first gets the English label, the
  // rest become empty), or one text node that is the whole label apart from a badge. Labels
  // shared by several items are replaced only where that item's selector matches.
  function applyEnglish() {
    if (!englishWanted() || !labelMap || !labelMap.size || !document.body) return;
    for (const node of replaced.keys()) if (!node.isConnected) replaced.delete(node);
    const done = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const pending = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) pending.push(node);
    for (const node of pending) {
      const parent = node.parentElement;
      if (replaced.has(node) || !node.nodeValue.trim() || !parent) continue;
      if (parent.closest(`script, style, textarea, ${FRAME_TAG}, ${ARROW_TAG}, ${WIDGET_TAG}`) || !parent.closest(MENU_LIKE)) continue;
      const clickable = parent.closest(STRONG_CLICKABLE);
      const owner = clickable && S.cleanLabel(clickable.textContent).length <= MAX_OWNER_LABEL ? clickable : parent;
      if (done.has(owner)) continue; // each element once per round
      done.add(owner);
      const nodes = textNodesOf(owner);
      if (nodes.some((n) => replaced.has(n))) continue; // already English
      const ownerLabel = S.cleanLabel(owner.textContent);
      const whole = labelMap.get(S.labelKey(ownerLabel));
      const english = whole && S.pickEnglish(whole, (sel) => owner.matches(sel) || !!owner.closest(sel));
      if (english) { // the element's whole label
        replaceWith(nodes, english, owner, ownerLabel);
        continue;
      }
      for (const n of nodes) { // one node that is the whole label apart from a badge
        const nodeLabel = S.cleanLabel(n.nodeValue);
        const single = nodeLabel && labelMap.get(S.labelKey(nodeLabel));
        const el = n.parentElement;
        const one = single && el && S.nodeIsWholeLabel(nodeLabel, ownerLabel) &&
          S.pickEnglish(single, (sel) => owner.matches(sel) || !!el.closest(sel));
        if (one) replaceWith([n], one, el, nodeLabel);
      }
    }
    englishObserver.takeRecords(); // our own edits must not trigger another round
  }

  function restoreEnglish() {
    for (const [node, original] of replaced) {
      if (node.isConnected) node.nodeValue = original;
    }
    for (const el of titled) {
      if (el.dataset.sejongTitle) {
        el.removeAttribute("title");
        delete el.dataset.sejongTitle;
      }
    }
    titled.clear();
    replaced.clear();
    englishObserver.takeRecords();
  }

  // ---------------------------------------------------------------- pop-up translation
  // PRIVACY: pop-up text stays in this frame. It goes only to dialog_bridge.js's L.translate
  // (Chrome's on-device Translator API + S.translateWithGlossary); never to background.js, the
  // backend or the console. The only message sent here is "ui:translationCss" (no page text).

  const OVERLAY_TAG = "sejong-nav-translation";
  const NAVIGATION = "nav, [role=navigation], [role=menu], [role=menubar], [role=tree], [role=tablist]";
  const FORM_FIELDS = "input:not([type=button]):not([type=submit]):not([type=reset]):not([type=hidden]):not([type=image]), " +
    "textarea, select, [role=grid], [role=table], [class*=w2grid i], table tr:nth-child(4)";
  const BUTTONS = "button, input[type=button], input[type=submit], [role=button], a[class*=btn i], [class*=btn i]";
  // dialog_bridge.js (same isolated world, loaded at document_start): the glossary and Chrome's
  // on-device translator, shared with the alert()/confirm() bridge.
  const L = globalThis.SejongLocalTranslate;
  let translationCss = null; // translation.css, from background.js
  let dismissed = null;      // the open pop-up whose overlay the student closed with ×
  let overlay = null;        // {host, popup, popupBox, text, body, job}
  let popupTimer = null;
  let popupPoll = null;

  const popupObserver = new MutationObserver((records) => {
    // Our own overlay moving (left/top) is not a change of the page.
    if (overlay && records.every((r) => r.target === overlay.host)) return;
    clearTimeout(popupTimer);
    popupTimer = setTimeout(scanPopups, 250);
  });

  function startPopupWatch() {
    popupObserver.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["style", "class", "open", "hidden", "aria-hidden"],
    });
    scanPopups();
  }

  // The DOM adapter for S.popupMessageText.
  const DOM_TEXT = {
    kids: (n) => n.childNodes,
    isText: (n) => n.nodeType === Node.TEXT_NODE,
    text: (n) => n.nodeValue,
    tag: (n) => (n.nodeType === Node.ELEMENT_NODE ? n.localName : "#other"),
    attr: (n, name) => (n.nodeType === Node.ELEMENT_NODE ? n.getAttribute(name) : null),
    hidden: (n) => {
      if (n.nodeType !== Node.ELEMENT_NODE) return true; // comments etc.
      const style = getComputedStyle(n);
      return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
    },
  };

  // A full-screen wrapper (Bootstrap .modal, a dimmed layer) → the box inside it.
  function popupBox(el) {
    const r = el.getBoundingClientRect();
    if (r.width < innerWidth * 0.9 || r.height < innerHeight * 0.9) return el;
    const inner = el.querySelector(".modal-content, .modal-dialog, .w2popup_window, [class*=content i], [class*=box i]");
    return inner && isVisible(inner) ? inner : el;
  }

  function popupInfo(el) {
    const box = popupBox(el);
    const r = box.getBoundingClientRect();
    const visible = isVisible(el) && el.getAttribute("aria-hidden") !== "true";
    return {
      el, box,
      semantic: el.matches(S.POPUP_SEMANTIC),
      site: el.matches(S.POPUP_SITE),
      ours: !!el.closest(`${OVERLAY_TAG}, ${WIDGET_TAG}, ${FRAME_TAG}, ${ARROW_TAG}`),
      visible,
      area: r.width * r.height,
      position: getComputedStyle(el).position,
      inNavigation: el.matches(MENU_CONTAINERS) || !!el.closest(NAVIGATION),
      inTable: !!el.closest("td, th, table"),
      hasForm: visible && [...el.querySelectorAll(FORM_FIELDS)].some(isVisible),
      text: visible ? S.popupMessageText(el, DOM_TEXT) : "",
    };
  }

  // The open pop-up to translate: outermost candidates that pass S.popupTrigger; the last one in
  // the page (pop-ups are appended, so the newest is on top).
  function findPopup() {
    const all = [...document.querySelectorAll(S.POPUP_SELECTOR)];
    const outer = all.filter((c) => !all.some((o) => o !== c && o.contains(c)));
    let found = null;
    for (const el of outer) {
      const info = popupInfo(el);
      if (S.popupTrigger(info)) found = info;
    }
    return found;
  }

  function scanPopups() {
    if (dead || !L) return;
    if (!settings.translatePopups) return removeOverlay();
    const found = findPopup();
    if (!found || found.el !== dismissed) dismissed = null; // closed: next time it opens, translate again
    if (overlay && (!found || found.el !== overlay.popup)) removeOverlay();
    if (!found || found.el === dismissed) return;
    if (overlay && overlay.text === found.text) return placeOverlay();
    showOverlay(found);
  }

  function removeOverlay() {
    clearInterval(popupPoll);
    popupPoll = null;
    if (!overlay) return;
    overlay.host.remove();
    overlay = null;
  }

  function makeNode(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text; // textContent only: page text is never parsed as HTML
    return node;
  }

  function showOverlay(found) {
    removeOverlay();
    const host = document.createElement(OVERLAY_TAG);
    setImportant(host, { display: "block", left: "-9999px", top: "0px" });
    const shadow = host.attachShadow({ mode: "closed" }); // the site's CSS cannot reach inside
    const style = makeNode("style");
    const box = makeNode("div", "box");
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", t("popup_overlay_label"));
    box.setAttribute("lang", "en");
    const body = makeNode("div", "body");
    const foot = makeNode("div", "foot");
    const close = makeNode("button", "close", "×");
    close.title = t("close");
    close.setAttribute("aria-label", t("close"));
    close.addEventListener("click", () => {
      dismissed = found.el;
      removeOverlay();
    });
    foot.append(makeNode("span", null, t("popup_translated_by")), close);
    box.append(body, foot);
    shadow.append(style, box);
    document.documentElement.append(host);
    const css = translationCss || C.send({ type: "ui:translationCss" }).then((a) => (a && a.ok ? a.data.css : ""));
    Promise.resolve(css).then((text) => {
      translationCss = text || translationCss;
      style.textContent = text || "";
      placeOverlay();
    }).catch(() => {});
    overlay = { host, popup: found.el, popupBox: found.box, text: found.text, body, job: {} };
    // Closes that change no watched attribute (an ancestor removed, a parent's class): check.
    popupPoll = setInterval(() => { if (!dead) scanPopups(); }, 1000);
    fillOverlay(overlay, found.text);
  }

  async function fillOverlay(o, text) {
    const job = (o.job = {});
    const stale = () => overlay !== o || o.job !== job;
    setBody(o, [makeNode("div", "note", t("translating"))]);
    const g = await L.loadGlossary();
    if (stale()) return;
    const known = L.phrase(text); // a known site message: the full sentence at once, no translator
    if (known) return setBody(o, [makeNode("div", "text", known)]);
    const state = await L.translatorState();
    if (stale()) return;
    if (state === "ready") {
      try {
        const english = await L.translate(text);
        if (!stale()) setBody(o, [makeNode("div", "text", english)]);
        return;
      } catch (e) { /* fall back to the glossary below */ }
      if (stale()) return;
    }
    const gloss = S.glossaryGloss(text, g);
    const parts = [];
    if (gloss.length) {
      const list = makeNode("ul", "terms");
      for (const term of gloss) {
        const li = makeNode("li");
        li.append(makeNode("span", "ko", term.ko + " "), document.createTextNode("— " + term.en));
        list.append(li);
      }
      parts.push(makeNode("div", "note", t("popup_key_terms")), list);
    }
    if (state === "download") {
      parts.push(makeNode("div", "note", t("translator_needs_download")));
      const button = makeNode("button", "action", t("download_translator"));
      button.addEventListener("click", () => downloadTranslator(o, text)); // the click = Chrome's user gesture
      parts.push(button);
    } else if (gloss.length) {
      parts.push(makeNode("div", "note", t("popup_gloss_only")));
    } else {
      return removeOverlay(); // nothing useful to show
    }
    setBody(o, parts);
  }

  async function downloadTranslator(o, text) {
    try {
      await L.download((percent) => {
        if (overlay === o) setBody(o, [makeNode("div", "note", t("downloading", [percent]))]);
      });
      if (overlay === o) fillOverlay(o, text);
    } catch (e) {
      if (overlay === o) setBody(o, [makeNode("div", "note", t("download_failed", [e.message]))]);
    }
  }

  function setBody(o, parts) {
    o.body.replaceChildren(...parts);
    placeOverlay();
  }

  // Next to / below the pop-up (S.placeTranslation), never over its buttons.
  function placeOverlay() {
    if (!overlay) return;
    const { host, popupBox: box } = overlay;
    const popup = box.getBoundingClientRect();
    const size = host.getBoundingClientRect();
    const buttons = [...overlay.popup.querySelectorAll(BUTTONS)].filter(isVisible).map((b) => b.getBoundingClientRect());
    const viewport = { width: document.documentElement.clientWidth || innerWidth, height: innerHeight };
    const at = S.placeTranslation(popup, { width: size.width, height: size.height }, viewport, buttons);
    const left = `${Math.round(at.x)}px`, top = `${Math.round(at.y)}px`;
    if (host.style.left !== left || host.style.top !== top) setImportant(host, { left, top });
  }
  const onViewportChange = () => { if (overlay) placeOverlay(); };
  addEventListener("scroll", onViewportChange, { passive: true, capture: true });
  addEventListener("resize", onViewportChange, { passive: true });

  // alert()/confirm() (page_hook.js) are answered by dialog_bridge.js: it runs at
  // document_start, so page-load alerts are covered too.

  // ---------------------------------------------------------------- events

  const onDocumentClick = (event) => {
    if (dead || !C.alive()) return; // an orphan from before an extension reload (C.onDead cleans up)
    if (event.target instanceof Element && event.target.closest(`${WIDGET_TAG}, ${ARROW_TAG}`)) return; // our own UI
    if (recording) recordClick(event.target);
    // The user clicked the highlighted step: save the next step (before the page navigates away).
    if (current && current.extra && event.target instanceof Node && current.el.contains(event.target)) {
      C.send({ type: "hint:clicked" }); // the hint's button: the extra step is done (the click goes on to the site)
    } else if (current && event.target instanceof Node && current.el.contains(event.target)) {
      if (current.reuse) {
        // Do not open yet another tab of that site: background.js focuses the open one.
        event.preventDefault();
        event.stopPropagation();
      }
      C.send({ type: "guide:clicked", index: current.index, startedAt: current.startedAt, reuse: current.reuse });
    }
    // After a click the menu may open or the page may change: look for the next step.
    if (guiding) setTimeout(() => C.send({ type: "guide:refresh" }), 500);
  };
  document.addEventListener("click", onDocumentClick, true);

  C.onMessage((msg, _sender, sendResponse) => {
    switch (msg && msg.type) {
      case "rec:scanFrame": {
        const hadEnglish = replaced.size > 0;
        if (hadEnglish) restoreEnglish(); // record the real Korean labels
        sendResponse(scanMenus());
        if (hadEnglish) updateEnglish();
        break;
      }
      case "guide:probe":
        sendResponse(probeSteps(msg.path));
        break;
      case "guide:show":
        guiding = true;
        showPointer(msg.path, msg.index, msg.startedAt, msg.reuse);
        sendResponse({ ok: true });
        break;
      case "hint:show": { // the optional extra step after a guide: a hint's button (data/hints.json)
        const item = S.extraStepItem(msg.extra);
        if (item) showPointer([item], 0, msg.extra.startedAt, false);
        sendResponse({ shown: !!(current && current.extra) });
        break;
      }
      case "widget:ping": // is the content script here? (toolbar icon, before injecting it)
        if (window !== window.top) return false;
        sendResponse({ ok: true });
        break;
      case "widget:toggle": // toolbar icon in widget mode (top frame only)
        if (window !== window.top) return false;
        if (widget) widget.toggle();
        sendResponse({ ok: !!widget });
        break;
      case "guide:clear":
        guiding = !!msg.guiding;
        clearPointer();
        sendResponse({ ok: true });
        break;
      default:
        return false;
    }
    return false;
  });

  // Called by a fresh copy (injected after an extension reload) on this orphaned one: remove
  // what it shows and stop what it watches.
  // Also run by context.js when the extension went away (reloaded while this tab was open):
  // this copy's widget, frame and arrow disappear (only its own: a fresh copy may already show
  // new ones) and nothing is listened to any more.
  instance.shutdown = () => {
    if (dead) return;
    dead = true;
    guiding = false;
    try { clearPointer(); } catch (e) { /* half gone */ }
    if (current) { current.frame.remove(); current.arrow.remove(); current = null; }
    if (widget) { try { widget.destroy(); } catch (e) { /* its host is removed below */ } widget = null; }
    englishObserver.disconnect();
    popupObserver.disconnect();
    clearTimeout(englishTimer);
    clearTimeout(popupTimer);
    try { removeOverlay(); } catch (e) { /* half gone */ }
    removeEventListener("scroll", onViewportChange, { capture: true });
    removeEventListener("resize", onViewportChange);
    document.removeEventListener("click", onDocumentClick, true);
  };
  C.onDead(() => instance.shutdown());

  // ---------------------------------------------------------------- floating widget

  // The default UI (widget.js), in the TOP frame of Sejong pages only, unless Settings →
  // Display is "Side panel" or it was closed with × (widgetHidden; the toolbar icon shows it
  // again). It only renders guide state and sends messages.
  async function updateWidget() {
    if (dead || window !== window.top) return;
    const { display, widgetHidden } = await C.storageGet(["display", "widgetHidden"]);
    const wanted = S.widgetWanted(display, widgetHidden);
    if (wanted && !widget) {
      widget = globalThis.SejongWidget.create(SITE);
      if (current && current.target) widget.setTarget(current.target);
    } else if (!wanted && widget) {
      widget.destroy();
      widget = null;
    }
  }
  C.onStorageChanged((changes, area) => {
    if (area === "local" && (changes.display || changes.widgetHidden)) updateWidget();
  });
  I.init().then(updateWidget, updateWidget);

  // A new page (or frame) loaded, also a new tab opened by SSO, or background.js injected this
  // copy into an open tab: if a guide is active, continue it.
  C.send({ type: "guide:refresh" });
})();
