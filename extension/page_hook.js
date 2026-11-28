// AI-generated — to be rewritten by me
// Runs in the PAGE's own JavaScript world (manifest: "world": "MAIN", run_at document_start,
// every frame), before the site's scripts. Korean university sites show many messages with
// window.alert()/confirm(). While Chrome's dialog is open the page cannot draw anything (no
// overlay can appear), so the English goes into the dialog itself, under the site's message,
// and disappears with it.
//
// This world has no chrome.* API: the setting and the glossary live in dialog_bridge.js
// (isolated world, also document_start). The question and the answer go through attributes on
// <html>, which both worlds share, synchronously (see dialog_bridge.js). Then the original
// alert/confirm is called with the message (+ the English); its return value is unchanged.
// If the site assigns its own window.alert/confirm later, that function is wrapped the same way.
// The text stays on this computer: no network, no logging.
//
// DEBUG (console): document.documentElement.dataset.sejongNavHook === "alert confirm", and
// String(window.alert) shows this wrapper instead of "[native code]".
(() => {
  if (window.__sejongNavHook) return;
  window.__sejongNavHook = true;
  const REQUEST = "data-sejong-nav-dialog";
  const REPLY = "data-sejong-nav-dialog-reply";
  const NAMES = ["alert", "confirm"];

  // → the dialog text with English (from dialog_bridge.js), or null to show the message as is.
  const english = (kind, message) => {
    const root = document.documentElement;
    if (!root) return null;
    let reply = null;
    try {
      root.removeAttribute(REPLY);
      root.setAttribute(REQUEST, JSON.stringify({ kind, message: String(message) }));
      document.dispatchEvent(new Event("sejong-nav-dialog")); // dialog_bridge.js answers synchronously
      reply = root.getAttribute(REPLY);
    } catch (e) { /* never break the site's dialog */ }
    try {
      root.removeAttribute(REQUEST);
      root.removeAttribute(REPLY);
    } catch (e) { /* ignore */ }
    return reply;
  };

  let depth = 0; // a site wrapper that calls our wrapper again: add the English only once
  const wrap = (kind, fn) => {
    const wrapped = function (message, ...rest) {
      if (depth) return fn.call(this, message, ...rest);
      depth++;
      try {
        const text = message === undefined ? "" : message;
        const shown = english(kind, text);
        return fn.call(this, shown || text, ...rest);
      } finally {
        depth--;
      }
    };
    wraps.add(wrapped);
    return wrapped;
  };
  const wraps = new WeakSet();

  for (const name of NAMES) {
    const original = window[name];
    if (typeof original !== "function") continue;
    let current = wrap(name, original);
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get() { return current; },
        // the site (or a library) replaces alert/confirm: wrap its function too
        set(value) { current = typeof value === "function" && !wraps.has(value) ? wrap(name, value) : value; },
      });
    } catch (e) {
      window[name] = current;
    }
  }

  const markInstalled = () => {
    if (document.documentElement) document.documentElement.setAttribute("data-sejong-nav-hook", NAMES.join(" "));
  };
  markInstalled();
  if (!document.documentElement) document.addEventListener("DOMContentLoaded", markInstalled, { once: true });
})();
