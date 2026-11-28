// AI-generated — to be rewritten by me
// Isolated world, document_start, every frame (manifest; background.js injects it into tabs that
// were open before the extension loaded). Two jobs:
//
// 1. THE alert()/confirm() BRIDGE. page_hook.js runs in the page's MAIN world, which has no
//    chrome.* API (no settings, no glossary). It asks this script, synchronously, through
//    attributes on <html> (DOM attributes are shared by both worlds; no CustomEvent.detail
//    crossing worlds, no postMessage the page could answer):
//      page_hook.js:  sets data-sejong-nav-dialog = {"kind","message"}, fires "sejong-nav-dialog"
//      this script:   reads it and sets data-sejong-nav-dialog-reply = the dialog text with English
//      page_hook.js:  reads the reply, removes both attributes, opens the dialog.
//    Answer: the phrasebook's sentence (data/phrasebook.json: whole messages, the first time,
//    no translator needed), else a translation this page already made, else the key words.
//    The setting, the phrasebook and the glossary are loaded here at document_start, before the site's scripts
//    have run for long, so page-load alerts are covered too.
//
// 2. LOCAL TRANSLATION for content.js's pop-up overlay (SejongLocalTranslate): the phrasebook,
//    the glossary and Chrome's on-device Translator API. Pop-up text is never sent anywhere or logged.
//
// DEBUG (console, any context):  document.documentElement.dataset
//   sejongNavHook:   "alert confirm"   page_hook.js has wrapped alert/confirm
//   sejongNavBridge: "ready 298"       this script is listening; glossary loaded (298 terms)
//                    "loading" / "off" (setting off) / "gone" (extension reloaded: reload the tab)
//   sejongNavLast:   what the last alert/confirm got: "phrasebook", "key words 3", "translated", "no Korean",
//                    "no glossary words", "off", "glossary not loaded yet" (never the text itself)
(() => {
  const S = globalThis.SejongShared;
  const C = globalThis.SejongContext;
  const I = globalThis.SejongI18n;
  if (!S || !C || !I) return;
  const previous = globalThis.SejongLocalTranslate;
  if (previous && previous.alive()) return; // one copy per frame
  const hostname = location.hostname || (self.origin && self.origin !== "null" ? new URL(self.origin).hostname : "");
  if (!S.siteForHost(hostname)) return;

  const ATTR = {
    request: "data-sejong-nav-dialog",
    reply: "data-sejong-nav-dialog-reply",
    bridge: "data-sejong-nav-bridge",
    last: "data-sejong-nav-last",
  };
  const LANGS = { sourceLanguage: "ko", targetLanguage: "en" };
  const t = (key, subs) => I.t(key, subs);
  let enabled = true;        // Settings → "Translate Korean pop-ups"
  let glossary = null;       // S.compileGlossary(extension/data/glossary.json)
  let phrasebook = S.compilePhrasebook([]); // S.compilePhrasebook(extension/data/phrasebook.json)
  let glossaryLoad = null;
  let translator = null;     // Chrome's Translator, once created
  const mtCache = new Map(); // message → English, in memory only (the same alert again); never stored

  const mark = (name, value) => {
    const root = document.documentElement;
    if (root) root.setAttribute(name, value);
  };
  const markBridge = () => mark(ATTR.bridge, !C.alive() ? "gone" : !enabled ? "off"
    : glossary ? `ready ${glossary.terms.length}` : "loading");

  function loadGlossary() {
    if (!glossaryLoad) {
      glossaryLoad = C.send({ type: "glossary:get" }).then((a) => {
        glossary = S.compileGlossary(a && a.ok && a.data ? a.data.terms : []);
        phrasebook = S.compilePhrasebook(a && a.ok && a.data ? a.data.phrases : []);
        markBridge();
        return glossary;
      });
    }
    return glossaryLoad;
  }

  // "ready" | "download" (needs a click: Chrome wants a user gesture) | "none"
  async function translatorState() {
    if (translator) return "ready";
    if (typeof Translator === "undefined") return "none";
    try {
      const availability = await Translator.availability(LANGS);
      if (availability === "available") {
        translator = await Translator.create(LANGS);
        return "ready";
      }
      return availability === "downloadable" || availability === "downloading" ? "download" : "none";
    } catch (e) {
      return "none"; // blocked in this frame (permissions policy)
    }
  }

  // The phrasebook's English for this whole message, or null (synchronous; null until loaded).
  const phrase = (text) => S.phraseFor(text, phrasebook);

  // Korean → English on this computer: the phrasebook, else the translator with the glossary
  // terms protected (S.translateWithGlossary).
  async function translate(text) {
    const g = await loadGlossary();
    const known = phrase(text);
    if (known) return known;
    if ((await translatorState()) !== "ready") throw new Error("no translator");
    return S.translateWithGlossary(text, g, (part) => translator.translate(part));
  }

  // The one-time language download; call it from a click. onProgress(0..100).
  async function download(onProgress) {
    translator = await Translator.create({
      ...LANGS,
      monitor(m) { m.addEventListener("downloadprogress", (e) => onProgress(Math.round(e.loaded * 100))); },
    });
  }

  // page_hook.js asks (synchronously, the dialog opens right after): answer at once with the
  // English this page already made, else the glossary's key words. After the dialog closes the
  // message is translated in memory, so the same message next time gets the full translation.
  const onPageDialog = () => {
    const root = document.documentElement;
    if (!root || !C.alive()) return;
    if (!enabled) return mark(ATTR.last, "off");
    let message;
    try { message = String(JSON.parse(root.getAttribute(ATTR.request)).message); } catch (e) { return; }
    if (!S.hasHangul(message)) return mark(ATTR.last, "no Korean");
    if (message.length > S.POPUP_MAX_TEXT) return mark(ATTR.last, "too long");
    const known = phrase(message);
    const english = known || mtCache.get(message) || null;
    const gloss = english || !glossary ? [] : S.glossaryGloss(message, glossary);
    const reply = S.dialogText(message, english, gloss, t);
    if (reply) root.setAttribute(ATTR.reply, reply);
    mark(ATTR.last, known ? "phrasebook" : english ? "translated" : !glossary ? "glossary not loaded yet"
      : gloss.length ? `key words ${gloss.length}` : "no glossary words");
    if (!english) setTimeout(() => warm(message), 0); // runs once the dialog is closed
  };

  async function warm(message) {
    try {
      const english = await translate(message);
      if (mtCache.size >= 50) mtCache.delete(mtCache.keys().next().value);
      mtCache.set(message, english);
    } catch (e) { /* no translator: the glossary again next time */ }
  }

  document.addEventListener("sejong-nav-dialog", onPageDialog);
  markBridge();
  C.storageGet(["translatePopups"]).then((r) => {
    enabled = r.translatePopups !== false;
    markBridge();
  });
  C.onStorageChanged((changes, area) => {
    if (area === "local" && changes.translatePopups) {
      enabled = changes.translatePopups.newValue !== false;
      markBridge();
    }
  });
  loadGlossary();
  I.init().catch(() => {});
  // The extension was reloaded: stop answering (a fresh copy takes over after the tab reloads).
  C.onDead(() => {
    document.removeEventListener("sejong-nav-dialog", onPageDialog);
    mark(ATTR.bridge, "gone");
  });

  globalThis.SejongLocalTranslate = Object.freeze({
    alive: () => C.alive(), loadGlossary, phrase, translatorState, translate, download,
  });
})();
