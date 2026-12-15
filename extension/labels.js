/**
 * Concise target labels for browser click steps (LIST-040).
 *
 * A real recording once produced a step that dumped half a page of link
 * text into the List: the click had normalized to a large actionable
 * container and the old label builder took its full innerText (200 chars).
 * This module builds a SHORT human label (MAX_LABEL_CHARS, word-boundary
 * truncated) with a strict preference order:
 *
 *   1. aria-label
 *   2. associated <label> text (form controls)
 *   3. element id / name attribute (skipping framework-generated ids)
 *   4. the element's OWN innerText (never ancestor text), truncated
 *   5. title / placeholder attributes
 *   6. tag name as the last resort
 *
 * Loaded as a classic content-script file BEFORE content.js (manifest
 * content_scripts ordering) and attaches to `globalThis.ListeriaLabels`.
 * It is also imported for side effects by tests/labels.test.mjs (Node sets
 * up no DOM; every DOM touch below is guarded so the pure logic stays
 * testable).
 */
(() => {
  /** Hard cap for click-target labels, truncated on a word boundary. */
  const MAX_LABEL_CHARS = 60;

  /** Collapse whitespace and truncate at MAX_LABEL_CHARS on a word
   *  boundary with an ellipsis. Defense in depth: guide.rs truncates again
   *  at render time. */
  function cap(text) {
    const collapsed = String(text || "").split(/\s+/).filter(Boolean).join(" ");
    if (collapsed.length <= MAX_LABEL_CHARS) return collapsed;
    const cut = collapsed.slice(0, MAX_LABEL_CHARS);
    const boundary = cut.lastIndexOf(" ");
    return `${(boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }

  /** Framework-generated ids (ember/react/vue/numeric) change between
   *  deploys, so they never make good labels. Mirrors selectorFor. */
  function isGeneratedId(id) {
    return /^(:?ember|react|vue|generated|\d)/i.test(id);
  }

  /** Concise human label for a clicked/changed element (see header). */
  function conciseLabel(element) {
    if (!element || typeof element.getAttribute !== "function") return "";
    // 1. aria-label: the author's own words for the control.
    const aria = element.getAttribute("aria-label");
    if (aria && aria.trim()) return cap(aria);
    // 2. Associated <label> elements (form controls only).
    if (element.labels && element.labels.length) {
      const text = [...element.labels].map((label) => label.innerText || "").join(" ");
      if (text.trim()) return cap(text);
    }
    // 3. Stable id / name attribute ("SearchButton", "q").
    const id = element.id || "";
    if (id && !isGeneratedId(id)) return cap(id);
    const name = element.getAttribute("name");
    if (name && name.trim()) return cap(name);
    // 4. The element's OWN visible text. innerText of the element itself
    //    (not of a closest() ancestor) still includes descendant text, so
    //    the 60-char word-boundary cap is what keeps container clicks sane.
    const ownText = element.innerText || "";
    if (ownText.trim()) return cap(ownText);
    // 5. title / placeholder hints.
    const hint = element.getAttribute("title") || element.getAttribute("placeholder");
    if (hint && hint.trim()) return cap(hint);
    // 6. Tag name, so a step never reads "Click \"\"".
    return (element.tagName || "").toLowerCase();
  }

  globalThis.ListeriaLabels = { conciseLabel, MAX_LABEL_CHARS };
})();
