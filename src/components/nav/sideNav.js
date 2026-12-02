// The left menu's look, ONE place for it: the admin sidebar (AdminLayout) and
// the partner portal's sidebar (pages/partner/partnerShared.jsx) both use it,
// so a park and a provider see the same enrops (Jessica 2026-12-02: "why not
// vertically on the left like regular enrops?").

export const SIDE_NAV = {
  PURPLE: "#1C004F",   // deep plum: wordmark, headings
  BRIGHT: "#5847C9",   // indigo: the page you're on
  LAVENDER: "#F2F0FF", // the menu's background
  INK: "#1a1a1a",
  MUTED: "#6b6b6b",
  RULE: "#e2dfd5",
  WIDTH: 240,
};

/** One menu item: lit = the page you're on; soon = shown but not open yet. */
export function sideNavItemStyle(lit, soon = false) {
  const { BRIGHT, INK, MUTED } = SIDE_NAV;
  return {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "9px 12px",
    margin: "2px 0",
    borderRadius: 8,
    borderLeft: lit ? `3px solid ${BRIGHT}` : "3px solid transparent",
    fontSize: 14,
    fontWeight: lit ? 600 : 500,
    color: lit ? BRIGHT : (soon ? MUTED : INK),
    background: lit ? "#fff" : "transparent",
    boxShadow: lit ? "0 1px 3px rgba(28, 0, 79, 0.08)" : "none",
    textDecoration: "none",
    cursor: soon ? "default" : "pointer",
    pointerEvents: soon ? "none" : "auto",
  };
}
