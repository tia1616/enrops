// Marketing on the partner portal (20261123r): what a partner asks for per
// class (a flyer, a social graphic), the provider's files against those asks,
// and the partner's logo. Pure, so it is tested without Supabase.
//
// Never part of compliance: nothing here feeds providerSummary, the
// requirements count, the Decision or any red status.

import { storedExtension } from "./providerDocumentLogic.js";

// `accessible`: whether a partner can ask for it to be accessible (ADA). A
// flyer yes; a social graphic no (Jessica 2026-11-23). The database holds the
// same rule (partner_marketing_asks_accessible_check).
export const MARKETING_ITEMS = [
  { key: "flyer", label: "Flyer", plural: "Flyers", lower: "a flyer", accessible: true,
    example: "e.g. 8.5 x 11 portrait, 4 weeks before the class starts" },
  { key: "social_graphic", label: "Social graphic", plural: "Social graphics", lower: "a social graphic", accessible: false,
    example: "e.g. 1080 x 1080 square, 4 weeks before the class starts" },
  // 20261130a (Stacey Allington, City of Vancouver: "our marketing coordinator
  // will combine all the camps into one post"): a plain picture per class with
  // no words on it, for a partner that makes its own posts. The same choices
  // as a social graphic (file types, logo, when, note; Jessica 2026-11-30:
  // "should match the other ones"), and a `purpose` line on both sides so no
  // one mistakes it for a finished flyer or post.
  { key: "image", label: "Image (no text)", plural: "Images (no text)", lower: "an image (no text)", accessible: false,
    purpose: (partnerName) => `Plain pictures with no words on them, for ${partnerName ? `${partnerName}'s` : "your"} own marketing and social posts.`,
    example: "e.g. one photo per camp, no words on it, so our coordinator can build one combined post" },
];
export const FILE_TYPES = [
  { key: "pdf", label: "PDF" },
  { key: "jpg", label: "JPG" },
  { key: "png", label: "PNG" },
];

// What "accessible (ADA)" asks of a flyer, in a line a provider can act on.
export const ACCESSIBLE_HINT =
  "Real text, not a picture of text; strong contrast; 12 pt or larger; alt text on images.";

export const itemOf = (key) => MARKETING_ITEMS.find((i) => i.key === key) ?? { key, label: key, lower: key };

/** "PDF or JPG", "PDF, JPG or PNG". */
export function typesText(types) {
  const labels = FILE_TYPES.filter((t) => (types || []).includes(t.key)).map((t) => t.label);
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
}

/** The asks a partner has switched on, in display order. */
export function wantedAsks(asks) {
  const on = new Map((asks || []).filter((a) => a.wanted).map((a) => [a.item_key, a]));
  return MARKETING_ITEMS.filter((i) => on.has(i.key)).map((i) => on.get(i.key));
}

/** One line saying what the partner wants for this item. */
export function askLine(ask, partnerName = "the partner") {
  if (!ask) return "";
  return [
    typesText(ask.file_types),
    ask.needs_logo ? `with ${partnerName}'s logo` : null,
    ask.needs_accessible && itemOf(ask.item_key).accessible ? "accessible (ADA)" : null,
    ask.lead_weeks ? `needed ${leadLabel(ask.lead_weeks)}` : null,
  ].filter(Boolean).join(" · ");
}

// LEAD TIME (20261130a, Jessica 2026-11-30): an ask is one standing rule for
// every class at the partner's sites, this term and later ones, so it carries
// "N weeks before each class starts", never a calendar date. Each class's own
// due date is its start date minus that, and this is the only place it is
// worked out (To do, Classes table and ask line all call these).

/** "4 weeks before each class starts" (or "" with no lead time). */
export function leadLabel(weeks) {
  const n = Number(weeks);
  if (!Number.isInteger(n) || n < 1) return "";
  return `${n} ${n === 1 ? "week" : "weeks"} before each class starts`;
}

/** A class's due date, YYYY-MM-DD: its start date minus the lead time. Null without both. */
export function classDueDate(firstDate, weeks) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(firstDate ?? "");
  const n = Number(weeks);
  if (!m || !Number.isInteger(n) || n < 1) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] - 7 * n));
  return d.toISOString().slice(0, 10);
}

/**
 * When this class's file is wanted, for the class's row: "due Mon, Jan 5", or
 * "needed now" once the date has come (amber, never red: marketing never
 * counts toward requirements). "" when there's no due date.
 */
export function dueText(due, today) {
  if (!due) return "";
  return today && due <= String(today) ? "needed now" : `due ${dayLabel(due)}`;
}

/** "Fri, Dec 4" from "2026-12-04", read as a calendar date (never shifted by timezone). */
export function dayLabel(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d ?? "");
  if (!m) return "";
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
    .toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

/** A reason this file can't be used for this ask, or null when it fits. */
export function fileProblemForAsk(file, ask, partnerName = "The partner") {
  if (!file) return null;
  const ext = storedExtension(file);
  if (!ext) return "Use a PDF, JPG or PNG.";
  if (!(ask?.file_types || []).includes(ext)) {
    return `${partnerName} takes ${typesText(ask?.file_types)} for ${itemOf(ask?.item_key).lower}.`;
  }
  if (file.size > 10 * 1024 * 1024) return "That file is over 10 MB. Try a smaller one.";
  return null;
}

export const mediaKey = (kind, classId, itemKey) => `${kind}:${classId}:${itemKey}`;

/**
 * Does this class still need promoting? Not when it was cancelled, and not
 * when it has finished (listed only so it can be invoiced, 20261125t).
 */
export const takesMarketing = (c) => c?.status !== "cancelled" && c?.status !== "finished";

/** class_media rows -> Map of mediaKey -> row. */
export function indexMedia(rows) {
  const m = new Map();
  for (const r of rows || []) {
    const kind = r.program_id ? "class" : "camp";
    m.set(mediaKey(kind, r.program_id ?? r.camp_session_id, r.item_key), r);
  }
  return m;
}

/** "Robotics Builders - Winter 2027 - Flyer.pdf": a name that says what it is when forwarded. */
export function shareName(classTitle, termLabel, itemKey, ext) {
  const clean = (s) => String(s || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const parts = [clean(classTitle) || "Class", clean(termLabel), itemOf(itemKey).label].filter(Boolean);
  return `${parts.join(" - ")}.${ext || "pdf"}`;
}

/** The extension a stored path ends in. */
export function extOfPath(path) {
  const m = /\.([a-z0-9]+)$/i.exec(path || "");
  return m ? m[1].toLowerCase() : "";
}

/** True for files a browser can show as a picture (a PDF shows as a tile). */
export const isPicture = (path) => ["jpg", "jpeg", "png"].includes(extOfPath(path));

/**
 * The gallery (Peachjar's flyer board): every file that's in, asked for or not
 * (a provider may add one before the partner asks, 20261124m), grouped by term
 * in the classes' own order. `groups` = groupClassesByTerm output
 * ([{ key, label, classes }]). Returns [{ key, label, cards: [{ c, ask, file, name }] }]
 * (`ask` = { item_key }), dropping terms with nothing in. Cancelled and finished classes are left out.
 */
export function galleryGroups(groups, media) {
  const idx = media instanceof Map ? media : indexMedia(media);
  return (groups || []).map((g) => ({
    key: g.key,
    label: g.label,
    cards: g.classes.filter(takesMarketing).flatMap((c) => MARKETING_ITEMS.map((i) => {
      const file = idx.get(mediaKey(c.kind, c.class_id, i.key));
      return file ? { c, ask: { item_key: i.key }, file, name: shareName(c.title, g.label, i.key, extOfPath(file.storage_path)) } : null;
    }).filter(Boolean)),
  })).filter((g) => g.cards.length > 0);
}

/** "Journey to STEAM - Winter 2027 - flyers and graphics.zip" */
export function zipName(providerName, termLabel) {
  const clean = (s) => String(s || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  return `${[clean(providerName), clean(termLabel)].filter(Boolean).join(" - ") || "Class"} - flyers and graphics.zip`;
}

/** Names inside one zip must differ: "x.pdf", "x (2).pdf". */
export function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const k = n.toLowerCase();
    const count = (seen.get(k) ?? 0) + 1;
    seen.set(k, count);
    return count === 1 ? n : n.replace(/(\.[^.]+)?$/, (ext) => ` (${count})${ext}`);
  });
}

/** Still worth promoting: takesMarketing, and (given today) not started yet. */
export const stillToPromote = (c, today) =>
  takesMarketing(c) && !(today && c?.first_date && c.first_date <= String(today));

/**
 * What the partner asked for that isn't on a class yet, per item:
 * [{ item, count, leadWeeks, nowCount, nextDue }]. Cancelled and finished
 * classes don't count, nor (given today) classes that have already started.
 * nowCount = missing classes whose due date has come; nextDue = the earliest
 * due date still ahead.
 */
export function mediaGaps(classes, asks, media, today = null) {
  const idx = media instanceof Map ? media : indexMedia(media);
  return wantedAsks(asks).map((a) => {
    const missing = (classes || []).filter((c) => stillToPromote(c, today) && !idx.has(mediaKey(c.kind, c.class_id, a.item_key)));
    const dues = missing.map((c) => classDueDate(c.first_date, a.lead_weeks)).filter(Boolean);
    return {
      item: itemOf(a.item_key),
      count: missing.length,
      leadWeeks: a.lead_weeks ?? null,
      nowCount: today ? dues.filter((d) => d <= String(today)).length : 0,
      nextDue: dues.filter((d) => !today || d > String(today)).sort()[0] ?? null,
    };
  }).filter((g) => g.count > 0);
}
