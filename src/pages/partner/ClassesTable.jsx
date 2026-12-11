// "Classes at your sites": every class and camp this provider runs at the
// partner's sites that has not ended or ended in the last 60 days ("Finished",
// 20261125t), with enrolled / max (Jessica 2026-11-19: "like 5/18"), the
// instructor, and a roster the partner opens in the row. The same panel shows
// which sessions were held and, where families registered through enrops,
// what they paid, with a download to attach to an invoice (Jessica
// 2026-11-25: "what info do they need?").
// Rendered by the partner's page AND the provider's own page for that partner
// (admin/PartnerRecord), like the rest of ProviderRecord, so both see the same
// numbers. The provider's page adds "Enter count" on a class it registers
// outside enrops (count_source 'provider').
//
// Loads its own data: listPartnerClasses (20261119a) decides who may see what,
// including per-site logins. A roster is fetched only when opened, and the
// database logs a partner's open in the same call.

import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import DocumentStatusBadge from "../../components/DocumentStatusBadge.jsx";
import { formatTermLabel } from "../../lib/terms.js";
import {
  listPartnerClasses, getClassRoster, getClassSummary, getRegistrationFields, setReportedEnrollment,
  getShowFamilyPayments, setShowFamilyPayments, getPartnerInvoicingNote, getProviderSaleSettings, getClassLastSessions,
} from "../../lib/partnerPortal.js";
import { todayIso } from "./partnerShared.jsx";
import SettingSwitch from "../../components/SettingSwitch.jsx";
import {
  scheduleText, enrolledText, countSourceText, classBadge, confirmationBadge, rosterAvailable,
  sortClasses, rosterDisplayRows, asksDismissal, showsHomeroom, groupClassesByTerm,
  detailsButtonText, sessionsHeadline, sessionStatusText, paidText, classSummaryCsv, summaryFileName, shortDate,
  paidByChild, childPaidText, termStatementCsv, statementFileName, canShareClass, partnerShareUrl,
} from "../../lib/partnerClasses.js";
import {
  listMarketingAsks, listClassMedia, uploadClassMedia, removeClassMedia, openMarketingFile,
} from "../../lib/partnerMarketing.js";
import {
  wantedAsks, indexMedia, mediaKey, itemOf, askLine, fileProblemForAsk, shareName, extOfPath, mediaGaps, galleryGroups,
  takesMarketing, stillToPromote, classDueDate, dueText, MARKETING_ITEMS, FILE_TYPES,
} from "../../lib/partnerMarketingLogic.js";
import MarketingGallery from "./MarketingGallery.jsx";

const TH = "border-b border-j2s-ink/10 bg-white px-3 py-2 text-left text-xs font-semibold text-j2s-ink/60";
const TD = "border-b border-j2s-ink/10 px-3 py-2 align-top";

const keyOf = (c) => `${c.kind}:${c.class_id}`;

// `onCount(n)`: how many classes loaded, for the count on the page's tab (null = failed).
// `onMediaGaps(gaps)`: what the partner asked for that isn't on a class yet
// ([{ item, count }], from mediaGaps), for the provider's To do list.
// `onAskMarketing()`: the partner's page takes it to the Marketing asks.
// `flyersHref`: the flyer board lives on its own page (the partner menu,
// 2026-12-01); "See them" goes there and the board is not repeated here.
// `hideHeading`: the page's own heading already says "Classes".
export default function ClassesTable({ partnerId, orgId, orgName, viewer = "partner", partnerName = "", canEdit = false, onCount, onMediaGaps, onAskMarketing, orgSlug = "", sharerName = "", flyersHref = "", hideHeading = false }) {
  const [classes, setClasses] = useState(null);
  // Marketing (20261123r): what the partner asks for, and the files on classes.
  const [asks, setAsks] = useState([]);
  const [media, setMedia] = useState(() => new Map());
  const [mediaError, setMediaError] = useState("");

  async function loadMedia() {
    try {
      const [a, m] = await Promise.all([listMarketingAsks(partnerId), listClassMedia(orgId)]);
      setAsks(a);
      setMedia(indexMedia(m));
      setMediaError("");
      return { a, m: indexMedia(m) };
    } catch (err) {
      setMediaError(`Couldn't load flyers and graphics: ${err?.message ?? "unknown error"}`);
      return null;
    }
  }
  const [loadError, setLoadError] = useState("");
  const [open, setOpen] = useState(null);          // key of the class whose roster is open
  const [rosters, setRosters] = useState({});      // key -> { rows, asks } | { error }
  const loadingRoster = useRef(new Set());
  const [edit, setEdit] = useState(null);          // { key, value, saving, error }
  const [saved, setSaved] = useState("");          // key just saved, for the confirmation in that row

  async function load() {
    try {
      const rows = await listPartnerClasses(partnerId);
      setClasses(sortClasses(rows));
      onCount?.(rows.length);
      setLoadError("");
    } catch (err) {
      setClasses((prev) => prev ?? []);
      onCount?.(null);
      setLoadError(`Couldn't load classes: ${err?.message ?? "unknown error"}`);
    }
  }

  // Provider side (20261125u): does this partner see what families paid?
  // undefined = loading, null = couldn't read (switch hidden).
  const [sharePaid, setSharePaid] = useState(undefined);
  const [sharePaidBusy, setSharePaidBusy] = useState(false);
  const [sharePaidError, setSharePaidError] = useState("");

  useEffect(() => {
    setClasses(null); setOpen(null); setRosters({}); setEdit(null); setSaved("");
    setSharePaid(undefined); setSharePaidError("");
    if (partnerId) { load(); if (orgId) loadMedia(); }
    if (viewer === "provider" && partnerId && orgId) {
      getShowFamilyPayments(orgId, partnerId).then(setSharePaid).catch(() => setSharePaid(null));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partnerId, orgId]);

  // "Share sign-up link" on the partner's view (Jessica 2026-11-25): only
  // where the link works (canShareClass, the provider's own share rule).
  const [saleSettings, setSaleSettings] = useState(null);
  const [lastSessions, setLastSessions] = useState(() => new Map());
  const [shared, setShared] = useState(null); // { key, word } just after a share/copy
  useEffect(() => {
    setSaleSettings(null); setLastSessions(new Map());
    if (viewer !== "partner" || !orgId || !orgSlug) return;
    getProviderSaleSettings(orgId).then(setSaleSettings).catch(() => setSaleSettings(null));
    getClassLastSessions(orgId).then(setLastSessions).catch(() => setLastSessions(new Map()));
  }, [viewer, orgId, orgSlug]);
  useEffect(() => {
    if (!shared) return;
    const t = setTimeout(() => setShared(null), 4000);
    return () => clearTimeout(t);
  }, [shared]);
  async function shareClass(c) {
    const url = partnerShareUrl(orgSlug, c.class_id, sharerName);
    const k = keyOf(c);
    try {
      if (navigator.share) {
        await navigator.share({ title: c.title || "Class", text: `Sign up for ${c.title || "this class"} at ${c.site || "our site"}`, url });
        setShared({ key: k, word: "Shared" });
        return;
      }
    } catch (err) {
      if (err?.name === "AbortError") return; // they closed the share sheet
    }
    try {
      await navigator.clipboard.writeText(url);
      setShared({ key: k, word: "Link copied" });
    } catch {
      window.prompt("Copy this sign-up link:", url);
    }
  }

  // Term statement (Jessica 2026-11-25): one file per partner per term.
  const [statementBusy, setStatementBusy] = useState(""); // term key being built
  const [statementError, setStatementError] = useState("");
  async function downloadStatement(g) {
    if (statementBusy) return;
    setStatementBusy(g.key); setStatementError("");
    try {
      const live = g.classes.filter((c) => c.status === "open" || c.status === "finished");
      const summaries = new Map();
      await Promise.all(live.map(async (c) => {
        try { summaries.set(keyOf(c), await getClassSummary(partnerId, c.kind, c.class_id)); }
        catch { summaries.set(keyOf(c), null); }
      }));
      const note = viewer === "provider" && orgId ? await getPartnerInvoicingNote(orgId, partnerId).catch(() => "") : "";
      const who = viewer === "provider" ? partnerName : orgName;
      const csv = termStatementCsv(g.label, live, summaries, {
        partnerName: viewer === "provider" ? partnerName : "", providerName: orgName, invoicingNote: note, today: todayIso(),
      });
      const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = statementFileName(who, g.label);
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setStatementError(`Couldn't build the ${g.label} statement: ${err?.message ?? "unknown error"}`);
    } finally {
      setStatementBusy("");
    }
  }

  async function toggleSharePaid(on) {
    setSharePaidBusy(true); setSharePaidError("");
    try {
      const now = await setShowFamilyPayments(orgId, partnerId, on);
      setSharePaid(now);
      // Open panels say "Not shown to ..." from the summary; keep them true.
      setRosters((m) => Object.fromEntries(Object.entries(m).map(([key, v]) =>
        [key, v?.summary ? { ...v, summary: { ...v.summary, shared: now } } : v])));
    } catch (err) {
      setSharePaidError(err?.message ?? "Couldn't save.");
    } finally {
      setSharePaidBusy(false);
    }
  }

  // The provider's To do list hears what's still missing.
  useEffect(() => {
    if (classes && onMediaGaps) onMediaGaps(mediaGaps(classes, asks, media, todayIso()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classes, asks, media]);

  const wanted = wantedAsks(asks);
  // Every item a class can carry (20261124m): what the partner asked for, with
  // its rules, and the rest open to the provider anyway (any PDF, JPG or PNG).
  // Plain images (20261130a) show only where they were asked for or one is
  // already in, so a partner that never asks doesn't get a third line per class.
  const rowItems = MARKETING_ITEMS.map((i) => wanted.find((a) => a.item_key === i.key)
    ?? { item_key: i.key, wanted: false, file_types: FILE_TYPES.map((t) => t.key) })
    .filter((a) => a.item_key !== "image" || a.wanted
      || (classes ?? []).some((c) => media.has(mediaKey(c.kind, c.class_id, "image"))));

  async function toggleRoster(c) {
    const k = keyOf(c);
    if (open === k) { setOpen(null); return; }
    setOpen(k);
    // Fetched fresh on every open, so a session an instructor confirms
    // meanwhile shows (and downloads) as held. The last answer stays on screen
    // until the new one lands.
    if (loadingRoster.current.has(k)) return;
    loadingRoster.current.add(k);
    try {
      // The roster only for a class families registered for in enrops; the
      // sessions (and what was paid) for every running or finished class.
      const withRoster = rosterAvailable(c);
      const [rows, fields, summary] = await Promise.all([
        withRoster ? getClassRoster(partnerId, c.kind, c.class_id) : null,
        withRoster ? getRegistrationFields(orgId, c.kind === "class" ? c.class_id : null) : null,
        getClassSummary(partnerId, c.kind, c.class_id),
      ]);
      const shown = withRoster ? rosterDisplayRows(rows) : null;
      setRosters((m) => ({ ...m, [k]: {
        rows: shown, asks: withRoster && asksDismissal(fields, c.kind), homeroom: withRoster && showsHomeroom(shown), summary,
        // Paid per child, built once per load (null = no money shown, no column).
        byChild: paidByChild(summary?.money),
      } }));
    } catch (err) {
      setRosters((m) => ({ ...m, [k]: { error: `Couldn't load this class's ${rosterAvailable(c) ? "roster and sessions" : "sessions"}: ${err?.message ?? "unknown error"}` } }));
    } finally {
      loadingRoster.current.delete(k);
    }
  }

  async function saveCount(c) {
    if (!edit || edit.saving) return;
    const n = Number(edit.value);
    if (edit.value === "" || !Number.isInteger(n) || n < 0 || n > 10000) {
      setEdit((e) => ({ ...e, error: "Enter a whole number, 0 or more." }));
      return;
    }
    setEdit((e) => ({ ...e, saving: true, error: "" }));
    try {
      await setReportedEnrollment(c.kind, c.class_id, n);
      // Counts just changed; a roster fetched earlier must not outlive them.
      setRosters({}); setOpen(null);
      await load();
      setEdit(null);
      setSaved(keyOf(c));
    } catch (err) {
      setEdit((e) => ({ ...e, saving: false, error: err?.message ?? "Couldn't save the count." }));
    }
  }

  const heading = viewer === "provider" ? `Classes at ${partnerName || "this partner"}'s sites` : "Classes at your sites";
  // Everything that's in, by term, for the flyer board, asked for or not.
  const gallery = classes?.length ? galleryGroups(groupClassesByTerm(classes, formatTermLabel), media) : [];

  return (
    <section className="mt-5 rounded-2xl bg-white shadow-card">
      {hideHeading ? <div className="pt-3" /> : <h2 className="px-4 pt-4 text-base font-bold text-j2s-ink">{heading}</h2>}
      {/* Revenue-split partners only (Jessica 2026-11-25). Off by default. */}
      {viewer === "provider" && sharePaid !== null && (
        <div className="mx-4 mt-2 flex items-center justify-between gap-3 rounded-lg border border-j2s-ink/10 px-3 py-2">
          <div className="text-sm">
            <div className="font-semibold text-j2s-ink">Show {partnerName || "this partner"} what families paid</div>
            <div className="text-xs text-j2s-ink/60">For partners you split revenue with. Off: they see sessions and rosters, not money.</div>
            {/* 20261125w: the end-of-class email the partner gets. */}
            <div className="text-xs text-j2s-ink/60">
              When each class ends, everyone at {partnerName || "the partner"} who has signed in gets an email with the sessions held{sharePaid ? " and what families paid" : ""}. You get a copy.
            </div>
            {sharePaidError && <div role="alert" className="text-xs text-red-700">{sharePaidError}</div>}
          </div>
          <SettingSwitch on={!!sharePaid} loading={sharePaid === undefined} busy={sharePaidBusy} disabled={!canEdit}
            label={`Show ${partnerName || "this partner"} what families paid`} onChange={toggleSharePaid} />
        </div>
      )}
      {loadError && <p className="error-text px-4 pt-2">{loadError}</p>}
      {statementError && <p role="alert" className="error-text px-4 pt-2">{statementError}</p>}
      {mediaError && <p className="error-text px-4 pt-2">{mediaError}</p>}
      {/* "Flyers on 2 of 4 classes": the partner sees at a glance what's in. */}
      {classes?.length > 0 && (wanted.length > 0 || gallery.length > 0) && (
        <p className="px-4 pt-1 text-sm text-j2s-ink/70">
          {/* A count for what was asked for, or anything already in. */}
          {rowItems.filter((a) => a.wanted || classes.some((c) => media.has(mediaKey(c.kind, c.class_id, a.item_key)))).map((a) => {
            const live = classes.filter(takesMarketing);
            const have = live.filter((c) => media.has(mediaKey(c.kind, c.class_id, a.item_key))).length;
            return `${itemOf(a.item_key).plural} on ${have} of ${live.length} classes`;
          }).join(" · ")}
          {gallery.length > 0 && (
            <>
              {" · "}
              {flyersHref ? (
                <Link to={flyersHref} className="font-semibold text-j2s-purple hover:underline">See them →</Link>
              ) : (
                <button type="button" className="font-semibold text-j2s-purple hover:underline"
                  onClick={() => document.getElementById(`flyer-board-${partnerId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}>
                  See them ↓
                </button>
              )}
            </>
          )}
        </p>
      )}
      {/* Nothing asked yet: tell the partner it can, and take it there. */}
      {viewer === "partner" && classes?.length > 0 && wanted.length === 0 && !mediaError && onAskMarketing && (
        <p className="px-4 pt-1 text-sm text-j2s-ink/70">
          Want a flyer, social graphic or plain images for each class?{" "}
          <button type="button" onClick={onAskMarketing} className="font-semibold text-j2s-purple hover:underline">
            Ask {orgName || "the provider"} for them →
          </button>
        </p>
      )}
      {classes === null ? (
        <p className="px-4 pb-4 pt-2 text-sm text-j2s-ink/60">Loading…</p>
      ) : classes.length === 0 ? (
        <p className="px-4 pb-4 pt-2 text-sm text-j2s-ink/70">
          {viewer === "provider"
            ? `You have no current, upcoming or recent classes at ${partnerName || "this partner"}'s sites.`
            : `${orgName || "This provider"} has no current, upcoming or recent classes at your sites.`}
        </p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table className="min-w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th className={`${TH} sticky left-0 z-10`}>Class</th>
                <th className={TH}>Enrolled</th>
                <th className={TH}>Status</th>
                <th className={TH}>Instructor</th>
              </tr>
            </thead>
            <tbody>
              {/* One heading row per term (Kacy Cullen, 2026-11-19), then its classes. */}
              {groupClassesByTerm(classes, formatTermLabel).flatMap((g) => [
                <tr key={`term:${g.key}`}>
                  <th colSpan={4} scope="rowgroup" className="border-b border-j2s-ink/10 bg-j2s-ink/[0.03] px-3 pb-1.5 pt-3 text-left text-sm font-bold text-j2s-ink">
                    {/* Pinned like the class column, so it stays on screen when a phone scrolls the table sideways. */}
                    <span className="sticky left-3 inline-flex flex-wrap items-baseline gap-x-3">
                      {g.label}
                      {g.classes.some((c) => c.status === "open" || c.status === "finished") && (
                        <button type="button" onClick={() => downloadStatement(g)} disabled={!!statementBusy}
                          className="text-xs font-semibold text-j2s-purple hover:underline disabled:opacity-60">
                          {statementBusy === g.key ? "Building…" : `Download ${g.label} statement`}
                        </button>
                      )}
                    </span>
                  </th>
                </tr>,
                ...g.classes.flatMap((c) => {
                const k = keyOf(c);
                const count = enrolledText(c);
                const roster = rosters[k];
                const canEnter = viewer === "provider" && canEdit && c.count_source === "provider";
                const editingThis = edit?.key === k;
                return [
                  <tr key={k}>
                    <td className={`${TD} sticky left-0 z-10 min-w-[11rem] max-w-[16rem] bg-white`}>
                      <div className="font-medium text-j2s-ink">{c.title || "Untitled class"}</div>
                      <div className="text-xs text-j2s-ink/55">{c.site}{c.kind === "camp" ? " · Camp" : ""}</div>
                      <div className="text-xs text-j2s-ink/55">{scheduleText(c)}</div>
                      {/* In the pinned first column so it is on screen on a phone. */}
                      {detailsButtonText(c, open === k) && (
                        <button type="button" onClick={() => toggleRoster(c)} aria-expanded={open === k}
                          className="mt-0.5 py-1 text-xs font-semibold text-j2s-purple hover:underline">
                          {detailsButtonText(c, open === k)}
                        </button>
                      )}
                      {viewer === "partner" && orgSlug && saleSettings && canShareClass(c, saleSettings, lastSessions.get(c.class_id) ?? null, todayIso()) && (
                        <div>
                          <button type="button" onClick={() => shareClass(c)}
                            className="py-1 text-xs font-semibold text-j2s-purple hover:underline">
                            Share sign-up link
                          </button>
                          {shared?.key === k && <span role="status" className="ml-2 text-xs text-emerald-700">{shared.word}</span>}
                        </div>
                      )}
                      {/* Flyer / social graphic (20261123r), in the pinned column so it's on a phone screen. */}
                      {takesMarketing(c) && !mediaError && rowItems.map((a) => (
                        <ClassMediaLine
                          key={a.item_key} c={c} ask={a} file={media.get(mediaKey(c.kind, c.class_id, a.item_key)) ?? null}
                          viewer={viewer} canEdit={canEdit} orgId={orgId} partnerName={partnerName} termLabel={g.label}
                          onChanged={loadMedia} siblings={classes}
                        />
                      ))}
                    </td>
                    <td className={`${TD} min-w-[9rem]`}>
                      {count != null && <div className="text-base font-semibold tabular-nums text-j2s-ink">{count}</div>}
                      <div className="text-xs text-j2s-ink/55">{countSourceText(c, { viewer, partnerName, orgName })}</div>
                      {canEnter && !editingThis && (
                        <button type="button" onClick={() => { setSaved(""); setEdit({ key: k, value: c.enrolled ?? "", saving: false, error: "" }); }}
                          className="mt-1 text-xs font-semibold text-j2s-purple hover:underline">
                          {c.enrolled == null ? "Enter count" : "Update count"}
                        </button>
                      )}
                      {canEnter && editingThis && (
                        <form className="mt-1 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); saveCount(c); }}>
                          <label htmlFor={`count-${k}`} className="sr-only">Enrolled in {c.title}</label>
                          <input id={`count-${k}`} type="number" inputMode="numeric" min="0" max="10000" step="1"
                            value={edit.value} onChange={(e) => setEdit((x) => ({ ...x, value: e.target.value, error: "" }))}
                            className="w-20 rounded border border-j2s-ink/20 px-2 py-1 text-sm" autoFocus />
                          <button type="submit" disabled={edit.saving} className="rounded bg-j2s-purple px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-60">
                            {edit.saving ? "Saving…" : "Save"}
                          </button>
                          <button type="button" disabled={edit.saving} onClick={() => setEdit(null)} className="text-xs text-j2s-ink/60 hover:underline">Cancel</button>
                          {edit.error && <div role="alert" className="w-full text-xs text-red-700">{edit.error}</div>}
                        </form>
                      )}
                      {saved === k && !editingThis && <div role="status" className="mt-1 text-xs font-semibold text-emerald-700">Count saved.</div>}
                    </td>
                    <td className={TD}>
                      <DocumentStatusBadge badge={classBadge(c)} />
                      {/* 20261211t: not yet confirmed with the partner (Kacy Cullen). */}
                      {confirmationBadge(c, todayIso()) && (
                        <div className="mt-1"><DocumentStatusBadge badge={confirmationBadge(c, todayIso())} /></div>
                      )}
                    </td>
                    <td className={`${TD} min-w-[8rem] text-j2s-ink/80`}>
                      {c.instructors?.length ? c.instructors.join(", ") : <span className="text-j2s-ink/45">Not assigned yet</span>}
                    </td>
                  </tr>,
                  open === k && (
                    <tr key={`${k}:roster`}>
                      <td colSpan={4} className="border-b border-j2s-ink/10 bg-j2s-ink/[0.02] px-3 py-3">
                        {roster && !roster.error && (
                          <ClassSummary c={c} summary={roster.summary} rows={roster.rows} termLabel={g.label} orgName={orgName}
                            viewer={viewer} partnerName={partnerName} />
                        )}
                        {!roster ? (
                          <p className="text-sm text-j2s-ink/60">Loading…</p>
                        ) : roster.error ? (
                          <p className="error-text">{roster.error}</p>
                        ) : roster.rows == null ? null : roster.rows.length === 0 ? (
                          <p className="text-sm text-j2s-ink/70">No one is enrolled yet.</p>
                        ) : (
                          <div className="overflow-x-auto">
                            <table className="min-w-full text-sm">
                              <thead>
                                <tr>
                                  <th className="px-2 py-1 text-left text-xs font-semibold text-j2s-ink/60">Student</th>
                                  <th className="px-2 py-1 text-left text-xs font-semibold text-j2s-ink/60">Grade</th>
                                  {roster.homeroom && <th className="px-2 py-1 text-left text-xs font-semibold text-j2s-ink/60">Homeroom</th>}
                                  {roster.asks && <th className="px-2 py-1 text-left text-xs font-semibold text-j2s-ink/60">Dismissal</th>}
                                  {/* Per child (Jessica 2026-11-25), only when the paid total is shown. */}
                                  {roster.byChild && <th className="px-2 py-1 text-left text-xs font-semibold text-j2s-ink/60">Paid</th>}
                                </tr>
                              </thead>
                              <tbody>
                                {roster.rows.map((r) => (
                                  <tr key={r.key}>
                                    <td className="px-2 py-1 text-j2s-ink">{r.name}</td>
                                    <td className="px-2 py-1 text-j2s-ink/80">{r.grade}</td>
                                    {roster.homeroom && <td className="px-2 py-1 text-j2s-ink/80">{r.homeroom ?? "Not stated"}</td>}
                                    {roster.asks && <td className="px-2 py-1 text-j2s-ink/80">{r.dismissal}</td>}
                                    {roster.byChild && (
                                      <td className="px-2 py-1 tabular-nums text-j2s-ink/80">{childPaidText(roster.byChild.get(r.key))}</td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </td>
                    </tr>
                  ),
                ];
              }),
              ])}
            </tbody>
          </table>
        </div>
      )}
      {/* The flyer board, below the classes so enrollment stays first on a
          phone (portal rule 1); "See them" at the top jumps here. */}
      {gallery.length > 0 && !flyersHref && (
        <div id={`flyer-board-${partnerId}`} className="scroll-mt-24 pb-4">
          <MarketingGallery groups={gallery} providerName={orgName} onAsk={viewer === "partner" ? onAskMarketing : undefined} />
        </div>
      )}
    </section>
  );
}

// Sessions held and what families paid, above the roster, with the download a
// partner attaches to an invoice. `summary` null = this login may not see it.
const SESSION_TONE = {
  held: "border-emerald-200 bg-emerald-50 text-emerald-800",
  cancelled: "border-j2s-ink/15 bg-j2s-ink/[0.04] text-j2s-ink/55 line-through",
  upcoming: "border-j2s-ink/15 bg-white text-j2s-ink/70",
  not_confirmed: "border-amber-200 bg-amber-50 text-amber-800",
};

function ClassSummary({ c, summary, rows, termLabel, orgName, viewer, partnerName }) {
  if (!summary) return null;
  const sessions = summary.sessions ?? [];
  const paid = paidText(summary.money, c.enrolled);
  // The provider sees the money either way; say when the partner doesn't.
  const hiddenFromPartner = viewer === "provider" && summary.shared === false;
  function download() {
    // The provider's download carries money only when the partner sees it too,
    // so a file forwarded to the partner never says more than their portal.
    const forFile = hiddenFromPartner ? { ...summary, money: null } : summary;
    const csv = classSummaryCsv(c, forFile, rows, { providerName: orgName, termLabel });
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = summaryFileName(c, termLabel);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div className="mb-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-sm font-semibold text-j2s-ink">{sessionsHeadline(sessions)}</div>
        <button type="button" onClick={download} className="text-xs font-semibold text-j2s-purple hover:underline">
          Download summary (CSV)
        </button>
      </div>
      {sessions.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Sessions">
          {sessions.map((s) => (
            <li key={`${s.date}:${s.status}`} title={sessionStatusText(s.status)}
              className={`rounded border px-1.5 py-0.5 text-xs tabular-nums ${SESSION_TONE[s.status] ?? SESSION_TONE.not_confirmed}`}>
              {shortDate(s.date)}{s.status === "held" ? "" : ` · ${sessionStatusText(s.status)}`}
            </li>
          ))}
        </ul>
      )}
      {paid && (
        <p className="mt-1.5 text-sm text-j2s-ink/80">
          {paid}
          {hiddenFromPartner && <span className="text-j2s-ink/55"> Only you see this; {partnerName || "the partner"} doesn't.</span>}
        </p>
      )}
    </div>
  );
}

// One asked-for item on one class. The provider views, adds (to this class and
// any others it covers), replaces or removes it. The partner's row only shows
// a small marker; viewing, sharing and downloading are in the gallery above.
function ClassMediaLine({ c, ask, file, viewer, canEdit, orgId, partnerName, termLabel, onChanged, siblings }) {
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState(null); // { ok } | { err }
  const label = itemOf(ask.item_key).label;
  const isProvider = viewer === "provider";
  const name = file ? shareName(c.title, termLabel, ask.item_key, extOfPath(file.storage_path)) : "";
  const btn = "py-0.5 text-xs font-semibold text-j2s-purple hover:underline disabled:opacity-60";

  async function run(kind, fn) {
    setBusy(kind);
    setNote(null);
    try { await fn(); } catch (err) { setNote({ err: err?.message ?? "Something went wrong." }); } finally { setBusy(""); }
  }

  // A picked file waits here while the provider says which other classes it
  // also covers ("upload once, use for several").
  const [pending, setPending] = useState(null); // { file, also: Set<key> } | null
  const others = (siblings || []).filter((o) => takesMarketing(o) && !(o.kind === c.kind && o.class_id === c.class_id));

  async function onPick(e) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    const problem = fileProblemForAsk(f, ask, partnerName || "The partner");
    if (problem) { setNote({ err: problem }); return; }
    if (others.length) { setNote(null); setPending({ file: f, also: new Set() }); return; }
    await doUpload(f, []);
  }

  async function doUpload(f, alsoFor) {
    setPending(null);
    await run("upload", async () => {
      const failed = await uploadClassMedia(orgId, c, ask.item_key, f, alsoFor);
      await onChanged();
      const done = 1 + alsoFor.length - failed.length;
      setNote(failed.length
        ? { err: `Added to ${done} ${done === 1 ? "class" : "classes"}; couldn't add it to ${failed.map((x) => x.c.title).join(", ")}.` }
        : { ok: done === 1 ? `${label} added.` : `${label} added to ${done} classes.` });
    });
  }

  // Each browser call happens inside the tap (see partnerMarketing.js).
  const view = () => run("view", () => openMarketingFile(file.storage_path, name, { view: true }));
  const remove = () => {
    if (!window.confirm(`Remove the ${label.toLowerCase()} from ${c.title || "this class"}?`)) return;
    run("remove", async () => { await removeClassMedia(c, ask.item_key); await onChanged(); });
  };
  const keyOfClass = (o) => `${o.kind}:${o.class_id}`;
  // This class's own due date (20261130a): its start minus the ask's lead
  // time. Only while it's still asked for, missing and not yet started.
  // A class that has already started isn't asked for any more (the same rule
  // mediaGaps uses for the To do), so it gets the quiet "+ Add" link, not amber.
  const today = todayIso();
  const asked = ask.wanted && stillToPromote(c, today);
  const due = !file && asked ? dueText(classDueDate(c.first_date, ask.lead_weeks), today) : "";

  // The partner's rows stay clean: a small marker when it's in, and only the
  // due date when it isn't (the gallery and the "1 of 4" count say the rest).
  if (!isProvider) {
    if (file) return <div className="mt-0.5 text-xs text-emerald-700">✓ {label}</div>;
    return due ? <div className="mt-0.5 text-xs text-j2s-ink/55">{label} {due}</div> : null;
  }

  const accept = ask.file_types.map((t) => (t === "pdf" ? "application/pdf" : t === "png" ? "image/png" : "image/jpeg")).join(",");

  // Not asked for and not added: one quiet link, never amber (20261124m).
  if (!asked && !file && !pending) {
    if (!canEdit) return null;
    return (
      <div className="mt-0.5 text-xs">
        <label className={`${btn} cursor-pointer`}>
          {busy === "upload" ? "Uploading…" : `+ Add a ${label.toLowerCase()}`}
          <input type="file" className="sr-only" disabled={!!busy} onChange={onPick} accept={accept} />
        </label>
        {note?.ok && <div role="status" className="text-emerald-700">{note.ok}</div>}
        {note?.err && <div role="alert" className="text-red-700">{note.err}</div>}
      </div>
    );
  }

  return (
    <div className="mt-0.5 text-xs">
      <span className="font-semibold text-j2s-ink/70">{label}:</span>{" "}
      {file ? <span className="text-emerald-700">✓ Added</span> : asked ? <span className="text-amber-700">Not added yet{due ? `, ${due}` : ""}</span> : null}
      <div className="flex flex-wrap gap-x-3">
        {file && <button type="button" className={btn} onClick={view} disabled={!!busy}>{busy === "view" ? "Opening…" : "View"}</button>}
        {canEdit && !pending && (
          <label className={`${btn} cursor-pointer`}>
            {busy === "upload" ? "Uploading…" : file ? "Replace" : "Upload"}
            <input type="file" className="sr-only" disabled={!!busy} onChange={onPick} accept={accept} />
          </label>
        )}
        {canEdit && file && !pending && <button type="button" className={btn} onClick={remove} disabled={!!busy}>Remove</button>}
      </div>
      {pending && (
        <div className="mt-1 rounded-lg border border-j2s-ink/15 bg-j2s-ink/[0.02] p-2">
          <div className="font-semibold text-j2s-ink">Use this {label.toLowerCase()} for other classes too?</div>
          <div className="mt-1 grid gap-1">
            {others.map((o) => (
              <label key={keyOfClass(o)} className="flex items-start gap-1.5">
                <input type="checkbox" className="mt-0.5 h-3.5 w-3.5"
                  checked={pending.also.has(keyOfClass(o))}
                  onChange={(e) => setPending((p) => {
                    const also = new Set(p.also);
                    if (e.target.checked) also.add(keyOfClass(o)); else also.delete(keyOfClass(o));
                    return { ...p, also };
                  })} />
                <span>{o.title || "Class"}</span>
              </label>
            ))}
          </div>
          <div className="mt-1.5 flex gap-3">
            <button type="button" className="rounded bg-j2s-purple px-2.5 py-1 text-xs font-semibold text-white"
              onClick={() => doUpload(pending.file, others.filter((o) => pending.also.has(keyOfClass(o))))}>
              {pending.also.size ? `Add to ${pending.also.size + 1} classes` : "Add to this class"}
            </button>
            <button type="button" className="text-xs text-j2s-ink/60 hover:underline" onClick={() => setPending(null)}>Cancel</button>
          </div>
        </div>
      )}
      {!file && asked && <div className="text-j2s-ink/55">{askLine(ask, partnerName)}{ask.note ? ` · ${ask.note}` : ""}</div>}
      {note?.ok && <div role="status" className="text-emerald-700">{note.ok}</div>}
      {note?.err && <div role="alert" className="text-red-700">{note.err}</div>}
    </div>
  );
}
