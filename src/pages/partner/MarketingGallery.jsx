// "Flyers & graphics" at the top of Classes (Jessica 2026-11-24, "take a step
// back ... delight"): every flyer and social graphic that's in, as thumbnails
// grouped by term, the way Peachjar shows a district its flyer board. Tap a
// picture to view it; Share sends the file itself (a park's marketing team);
// "Download all" hands back one zip per term. Same section on both pages.

import { useEffect, useRef, useState } from "react";
import {
  marketingFileUrl, openMarketingFile, copyMarketingLink, canShareFiles, prepareShareFile, shareFile,
  makeZip, COPY_LINK_DAYS,
} from "../../lib/partnerMarketing.js";
import { isPicture, zipName, uniqueNames, itemOf, extOfPath } from "../../lib/partnerMarketingLogic.js";
import { pdfFirstPage } from "../../lib/pdfThumb.js";

// `onAsk()` (partner logins that can edit the asks): "Change what you ask ... for"
// beside the heading, where a partner looks (Jessica 2026-11-25).
// `hideTitle`: the Flyers page's own heading already says it.
export default function MarketingGallery({ groups, providerName, onAsk, hideTitle = false }) {
  const total = groups.reduce((n, g) => n + g.cards.length, 0);
  if (!total) return null;
  return (
    <div className="px-4 pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        {hideTitle ? <span /> : <h3 className="text-sm font-bold text-j2s-ink">Flyers &amp; graphics</h3>}
        {onAsk && (
          <button type="button" onClick={onAsk} className="text-sm font-semibold text-j2s-purple hover:underline">
            Change what you ask {providerName || "the provider"} for →
          </button>
        )}
      </div>
      {groups.map((g) => <TermGallery key={g.key} group={g} providerName={providerName} />)}
    </div>
  );
}

function TermGallery({ group, providerName }) {
  const [zipping, setZipping] = useState(false);
  const [zipUrl, setZipUrl] = useState(null); // ready to save: a real link the person taps
  const [note, setNote] = useState(null);
  const fileName = zipName(providerName, group.label);

  // Free the zip when it's replaced or the page goes.
  useEffect(() => () => { if (zipUrl) URL.revokeObjectURL(zipUrl); }, [zipUrl]);

  async function downloadAll() {
    setZipping(true);
    setNote(null);
    try {
      const names = uniqueNames(group.cards.map((k) => k.name));
      setZipUrl(await makeZip(group.cards.map((k, i) => ({ path: k.file.storage_path, name: names[i] }))));
    } catch (err) {
      setNote({ err: `Couldn't make the download: ${err?.message ?? "unknown error"}` });
    } finally {
      setZipping(false);
    }
  }

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-xs font-semibold uppercase tracking-wide text-j2s-ink/55">{group.label}</div>
        {group.cards.length > 1 && (zipUrl ? (
          <a href={zipUrl} download={fileName} className="rounded bg-j2s-purple px-2.5 py-1 text-xs font-semibold text-white">
            Save all {group.cards.length} (zip)
          </a>
        ) : (
          <button type="button" onClick={downloadAll} disabled={zipping} className="text-xs font-semibold text-j2s-purple hover:underline disabled:opacity-60">
            {zipping ? "Getting them ready…" : `Download all ${group.cards.length}`}
          </button>
        ))}
      </div>
      {note?.err && <p role="alert" className="text-xs text-red-700">{note.err}</p>}
      {/* Three across on a phone, so a term's flyers fit on one screen. */}
      <ul className="mt-1.5 grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
        {group.cards.map((k) => <Card key={k.file.storage_path} card={k} />)}
      </ul>
    </div>
  );
}

function Card({ card }) {
  const { c, ask, file, name } = card;
  const [thumb, setThumb] = useState(null);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState(null);
  const [prepared, setPrepared] = useState(null);
  const picture = isPicture(file.storage_path);
  const isPdf = extOfPath(file.storage_path) === "pdf";
  const tileRef = useRef(null);
  const [seen, setSeen] = useState(false);
  const [pdfDone, setPdfDone] = useState(false); // tried; null thumb = keep the "PDF" tile

  useEffect(() => {
    let cancelled = false;
    if (picture) marketingFileUrl(file.storage_path, { days: 1 }).then((u) => { if (!cancelled) setThumb(u); }).catch(() => {});
    return () => { cancelled = true; };
  }, [file.storage_path, picture]);

  // A PDF's first page, drawn once its card scrolls into view (lib/pdfThumb.js).
  useEffect(() => {
    if (!isPdf || seen) return undefined;
    const el = tileRef.current;
    if (!el || typeof IntersectionObserver === "undefined") { setSeen(true); return undefined; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setSeen(true); io.disconnect(); }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [isPdf, seen]);

  useEffect(() => {
    if (!isPdf || !seen) return undefined;
    let cancelled = false;
    let made = null;
    setPdfDone(false);
    setThumb(null);
    marketingFileUrl(file.storage_path, { days: 1 })
      .then((u) => pdfFirstPage(u))
      .catch(() => null)
      .then((img) => {
        if (cancelled) { if (img) URL.revokeObjectURL(img); return; }
        made = img;
        setThumb(img);
        setPdfDone(true);
      });
    return () => { cancelled = true; if (made) URL.revokeObjectURL(made); };
  }, [file.storage_path, isPdf, seen]);

  async function run(kind, fn) {
    setBusy(kind);
    setNote(null);
    try { await fn(); } catch (err) { setNote({ err: err?.message ?? "Something went wrong." }); } finally { setBusy(""); }
  }
  // Browser calls happen inside the tap (see partnerMarketing.js).
  const view = () => run("view", () => openMarketingFile(file.storage_path, name, { view: true }));
  const download = () => run("download", () => openMarketingFile(file.storage_path, name));
  const share = () => {
    if (!canShareFiles()) {
      run("share", async () => {
        await copyMarketingLink(file.storage_path, name);
        setNote({ ok: `Link copied (works ${COPY_LINK_DAYS} days).` });
      });
      return;
    }
    run("share", async () => {
      const f = prepared ?? await prepareShareFile(file.storage_path, name);
      const r = await shareFile(f);
      if (r === "again") { setPrepared(f); setNote({ ok: "Ready. Tap Share again." }); } else setPrepared(null);
    });
  };

  const btn = "text-xs font-semibold text-j2s-purple hover:underline disabled:opacity-60";
  return (
    <li className="overflow-hidden rounded-xl border border-j2s-ink/10 bg-white">
      <button type="button" onClick={view} className="block w-full" aria-label={`View ${name}`}>
        <span ref={tileRef} className="flex aspect-[4/5] w-full items-center justify-center bg-j2s-ink/[0.04]">
          {thumb
            ? <img src={thumb} alt="" className="h-full w-full object-contain" loading="lazy" />
            : <span className="text-sm font-bold text-j2s-ink/45">{picture || (isPdf && seen && !pdfDone) ? "…" : "PDF"}</span>}
        </span>
      </button>
      <div className="p-1.5">
        <div className="line-clamp-2 text-[11px] font-semibold leading-snug text-j2s-ink">{c.title || "Class"}</div>
        <div className="text-[10px] text-j2s-ink/55">{itemOf(ask.item_key).label}</div>
        <div className="mt-1 flex flex-wrap gap-x-2.5 gap-y-1">
          <button type="button" className={btn} onClick={share} disabled={!!busy}>{busy === "share" ? "Sharing…" : "Share"}</button>
          <button type="button" className={btn} onClick={download} disabled={!!busy}>Download</button>
        </div>
        {note?.ok && <div role="status" className="mt-0.5 text-[11px] text-emerald-700">{note.ok}</div>}
        {note?.err && <div role="alert" className="mt-0.5 text-[11px] text-red-700">{note.err}</div>}
      </div>
    </li>
  );
}
