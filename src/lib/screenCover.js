// screenCover: one signal for "a panel is covering the screen right now".
//
// WHY (Jeff, The Ukulele Project, 2026-11-30, writing a class-cancelled message
// from an iPhone on a jetway): Message families "was pretty laggy on the iPhone.
// The send message button wouldn't show because the update now was blocking it. I
// hit update and lost my message. Then the talk to Ennie button was blocking the
// send button and the screen behind the message was scrolling instead of the send
// message screen."
//
// Three things floated over a full-screen panel, each on its own: the "New version
// available" toast (pressing Update reloads the page and discards whatever was
// typed), the "Ask Ennie" corner button, and the page underneath, which kept
// scrolling. One shared signal fixes all three:
//
//   useCoversScreen(active)  - a panel calls this while it is open. It counts as a
//                              cover and pins the page underneath.
//   useScreenCovered()       - the toast and the Ennie button read it, and step
//                              aside while anything covers the screen.
//
// THE PAGE LOCK IS position:fixed, NOT overflow:hidden. iPhone Safari keeps
// scrolling the page under `body { overflow: hidden }` when the touch starts on the
// overlay - which is exactly the "screen behind was scrolling" Jeff saw. Pinning the
// body at its current offset and restoring the offset on release is the standard
// fix, and it is the same on every browser. Counted, so two covers at once (a panel
// and Ennie's phone sheet) release the page only when the last one closes.

import { useEffect, useSyncExternalStore } from "react";

let covers = 0;
let saved = null; // { scrollY, styles } while the page is pinned
const listeners = new Set();

function emit() {
  for (const l of listeners) l();
}

function pinPage() {
  if (typeof document === "undefined") return;
  const body = document.body;
  const scrollY = window.scrollY || window.pageYOffset || 0;
  saved = {
    scrollY,
    styles: {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      overflow: body.style.overflow,
    },
  };
  body.style.position = "fixed";
  body.style.top = `-${scrollY}px`;
  body.style.left = "0";
  body.style.right = "0";
  body.style.width = "100%";
  body.style.overflow = "hidden";
}

function unpinPage() {
  if (typeof document === "undefined" || !saved) return;
  const body = document.body;
  Object.assign(body.style, saved.styles);
  const y = saved.scrollY;
  saved = null;
  // Back where the operator was, not at the top of the page.
  window.scrollTo(0, y);
}

function acquire() {
  covers += 1;
  if (covers === 1) pinPage();
  emit();
}

function release() {
  covers = Math.max(0, covers - 1);
  if (covers === 0) unpinPage();
  emit();
}

/** Call from a panel that covers the screen; `active` false = not covering. */
export function useCoversScreen(active = true) {
  useEffect(() => {
    if (!active) return undefined;
    acquire();
    return release;
  }, [active]);
}

/** True while any panel covers the screen. */
export function useScreenCovered() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => covers > 0,
    () => false,
  );
}

// Exported for the test only.
export const __screenCoverForTest = { acquire, release, count: () => covers };
