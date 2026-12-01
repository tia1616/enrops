// The height of a bar pinned to the bottom of the page, as --ennie-lift, so the
// "Ask Ennie" button and the "new version" notice sit above it, not under it.
// Its own small file so a page with a bottom bar (the partner menu) needn't
// load the whole Ennie chat to use it. EnnieChat.jsx re-exports it.

import { useLayoutEffect } from "react";

export const LIFT_VAR = "--ennie-lift";

// A page with a bar pinned to the bottom passes that bar's ref; the corner
// button sits above it for as long as the bar is mounted.
export function useEnnieLift(ref) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const root = document.documentElement;
    const set = () => root.style.setProperty(LIFT_VAR, `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(set) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty(LIFT_VAR);
    };
  }, [ref]);
}
