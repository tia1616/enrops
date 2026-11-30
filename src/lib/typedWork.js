// typedWork: does typing into this element create work that a page reload would
// lose? Used by PwaUpdateToast, which stays hidden on a page once you have typed
// work into it (Jessica 2026-11-30, after Jeff lost a message to the Update
// button). Pure, so the rule is pinned by typedWork.test.mjs.
//
// COUNTS: a text box, a text area, a rich editor (contenteditable), number/date
// fields, a dropdown - anything a person would have to enter again.
// DOES NOT COUNT: search boxes (filtering a list loses nothing), tick boxes, radio
// buttons, buttons, colour pickers and file pickers.

const NOT_WORK_INPUT_TYPES = new Set([
  "search", "checkbox", "radio", "button", "submit", "reset", "file", "color", "range", "image", "hidden",
]);

export function isWorkTypingTarget(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  // A dropdown choice is work too: a reload resets it (code review 2026-11-30).
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return !NOT_WORK_INPUT_TYPES.has(type);
  }
  // Rich editors: the input event fires on the contenteditable root (or a child
  // inside it, in which case isContentEditable is inherited and still true).
  return el.isContentEditable === true;
}
