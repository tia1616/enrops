// The partner Home (the partner menu, Jessica 2026-12-01): totals across
// providers, and the short list of what needs the partner's attention. Pure, so
// it is tested without a page.

const OK_TONES = new Set(["good", "warn"]);

/**
 * Every provider's classesAtAGlance added up. `glances`: array of glance
 * objects, null for a provider whose classes couldn't load. Returns
 * { running, upcoming, children, partial } (partial = a provider is missing).
 */
export function totalGlance(glances) {
  const list = glances || [];
  const ok = list.filter(Boolean);
  return {
    running: ok.reduce((n, g) => n + (g.running || 0), 0),
    upcoming: ok.reduce((n, g) => n + (g.upcoming || 0), 0),
    children: ok.reduce((n, g) => n + (g.children || 0), 0),
    partial: ok.length < list.length,
  };
}

/**
 * What needs the partner: a required document missing or expired, instructors
 * not current, a flyer it asked for that is due and not in.
 * `safety`: [{ m, summary }] (providerSummary); `marketing`: [{ m, gaps }]
 * (mediaGaps). Returns [{ key, provider, text, to, tone }], safety first;
 * tone 'bad' (red) or 'attention' (amber: marketing never counts as safety).
 */
export function attentionItems(safety, marketing, gapText) {
  const items = [];
  for (const { m, summary: s } of safety || []) {
    const gaps = (s.business || []).filter((b) => !OK_TONES.has(b.badge?.tone)).map((b) => b.label);
    if (gaps.length) {
      items.push({ key: `docs:${m.partner_id}`, provider: m.organization_name, text: `Needs ${gaps.join(", ")}`,
        to: `/partner/${m.partner_id}#documents`, tone: "bad" });
    }
    const i = s.instructors;
    if (i?.total && i.badge && !OK_TONES.has(i.badge.tone)) {
      items.push({ key: `staff:${m.partner_id}`, provider: m.organization_name,
        text: `${i.current} of ${i.total} ${i.total === 1 ? "instructor" : "instructors"} current`,
        to: `/partner/${m.partner_id}#instructors`, tone: "bad" });
    }
  }
  for (const { m, gaps } of marketing || []) {
    for (const g of gaps || []) {
      if (!g.nowCount) continue;
      items.push({ key: `media:${m.partner_id}:${g.item.key}`, provider: m.organization_name, text: gapText(g),
        to: "/partner/flyers", tone: "attention" });
    }
  }
  return items;
}
