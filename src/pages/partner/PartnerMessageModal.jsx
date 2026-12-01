// "Message <provider>" / "Message <partner>" (20261130a; Stacey Allington,
// City of Vancouver, 2026-11-30: "How do you send a general message to the
// partner from enrops?").
//
// The "Send Message" on a vendor profile that vendor portals use: a subject, a
// message, send. It goes as an ordinary email with reply-to set to whoever
// wrote it, so the conversation carries on in email and there is no inbox to
// check. Both sides see the same Sent list.
//
// The message box is RichBodyEditor, the one editor Message families and the
// campaign tools already use (bold, italic, link, nothing that shows markup).
// No merge fields: a message to one office has no one to personalise.
//
// Who receives it is decided in the database, never here: to a provider it is
// that provider's owners and admins; to a partner it is the contacts ticked
// below, by id.

import { useEffect, useState } from "react";
import RichBodyEditor from "../../components/RichBodyEditor.jsx";
import { sanitizeRichHtml, stripHtml } from "../admin/marketing-v2/bodyEditorUtils.js";
import { sendPartnerMessage, listPartnerMessages, listMessageContacts } from "../../lib/partnerMessages.js";
import { formatDate } from "../../lib/providerDocumentLogic.js";
import { localDateOf } from "../../lib/partnerPortalLogic.js";
import { useCoversScreen } from "../../lib/screenCover.js";

// The button that opens it, the same on both sides (Jessica 2026-11-30: "a
// different color with a messaging icon"): filled orange with a speech bubble,
// so it reads as an action apart from the purple outline buttons around it.
export function MessageButton({ name, onClick }) {
  return (
    <button type="button" onClick={onClick}
      className="inline-flex items-center gap-2 rounded-lg bg-j2s-orange px-3 py-1.5 text-sm font-semibold text-j2s-ink shadow-sm hover:brightness-95">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
      Message {name}
    </button>
  );
}

export default function PartnerMessageModal({ partnerId, direction, orgName = "", partnerName = "", onClose }) {
  const toProvider = direction === "to_provider";
  const toName = toProvider ? (orgName || "the provider") : (partnerName || "the partner");
  const [view, setView] = useState("write");
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [copyMe, setCopyMe] = useState(true);
  const [contacts, setContacts] = useState(toProvider ? [] : null);
  const [picked, setPicked] = useState(() => new Set());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [sent, setSent] = useState(null);
  // A full-screen panel: the "new version" notice and the page underneath step
  // aside while it's open, so Update can't reload away a half-written message.
  useCoversScreen(true);

  useEffect(() => {
    if (toProvider) return undefined;
    let cancelled = false;
    listMessageContacts(partnerId)
      .then((c) => { if (!cancelled) setContacts(c); })
      .catch((e) => { if (!cancelled) { setContacts([]); setError(`Couldn't load ${toName}'s contacts: ${e?.message ?? "unknown error"}`); } });
    return () => { cancelled = true; };
  }, [partnerId, toProvider]);

  function loadSent() {
    setSent(null);
    listPartnerMessages(partnerId)
      .then(setSent)
      .catch((e) => { setSent([]); setError(`Couldn't load sent messages: ${e?.message ?? "unknown error"}`); });
  }
  useEffect(() => { loadSent(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [partnerId]);

  // Escape closes, like every other box here, unless a send is in flight.
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !sending) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sending, onClose]);

  const bodyEmpty = !stripHtml(bodyHtml || "").trim();
  const missing = !subject.trim() ? "Add a subject." : bodyEmpty ? "Write your message." : (!toProvider && picked.size === 0) ? "Tick who gets it." : "";

  async function send() {
    if (missing || sending) return;
    setSending(true); setError(""); setDone("");
    try {
      const res = await sendPartnerMessage({
        partnerId, direction, subject: subject.trim(), bodyHtml: sanitizeRichHtml(bodyHtml),
        contactIds: toProvider ? null : [...picked], copyMe,
      });
      const n = res?.to_count ?? 0;
      setDone(toProvider
        ? `Sent to ${toName}. Their reply comes to your email.`
        : `Sent to ${n} ${n === 1 ? "person" : "people"} at ${toName}. Replies come to your email.`);
      setSubject(""); setBodyHtml(""); setPicked(new Set());
      loadSent();
    } catch (e) {
      setError(`That didn't send: ${e?.message ?? "unknown error"}`);
    } finally {
      setSending(false);
    }
  }

  const sentCount = sent?.length ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 sm:items-center"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !sending) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="partner-message-title"
        className="w-full max-w-xl rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <h2 id="partner-message-title" className="text-lg font-bold text-j2s-ink">Message {toName}</h2>
          <button type="button" onClick={onClose} disabled={sending} aria-label="Close"
            className="rounded px-2 text-xl leading-none text-j2s-ink/50 hover:text-j2s-ink">×</button>
        </div>

        <div className="mt-3 flex gap-4 border-b border-j2s-ink/10 text-sm" role="tablist">
          {[["write", "Write a message"], ["sent", `Sent${sent ? ` (${sentCount})` : ""}`]].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}
              className={`-mb-px border-b-2 pb-2 font-semibold ${view === k ? "border-j2s-purple text-j2s-purple" : "border-transparent text-j2s-ink/55"}`}>
              {label}
            </button>
          ))}
        </div>

        {done && <p role="status" className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">{done}</p>}
        {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}

        {view === "write" ? (
          <div className="mt-3 grid gap-3">
            <div className="text-sm text-j2s-ink">
              <span className="font-semibold">To: </span>
              {toProvider ? `${toName}'s team` : null}
            </div>
            {!toProvider && (
              contacts === null ? <p className="-mt-2 text-sm text-j2s-ink/60">Loading…</p>
                : contacts.length === 0 ? (
                  <p className="-mt-2 text-sm text-j2s-ink/70">No one at {toName} has an email on file. Add a contact in Locations first.</p>
                ) : (
                  <div className="-mt-2 max-h-40 overflow-y-auto rounded-lg border border-j2s-ink/10 px-3 py-2">
                    {contacts.map((c) => (
                      <label key={c.id} className="flex items-center gap-2 py-1 text-sm text-j2s-ink">
                        <input type="checkbox" className="h-4 w-4" checked={picked.has(c.id)} disabled={sending}
                          onChange={(e) => { setDone(""); setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; }); }} />
                        <span>{c.contact_name || c.contact_email}</span>
                        {c.contact_name && <span className="truncate text-xs text-j2s-ink/50">{c.contact_email}</span>}
                      </label>
                    ))}
                  </div>
                )
            )}
            <label className="block text-sm font-semibold text-j2s-ink">
              Subject
              <input type="text" maxLength={200} value={subject} disabled={sending} onChange={(e) => { setDone(""); setSubject(e.target.value); }}
                placeholder={toProvider ? "e.g. Images for our winter camps post" : "e.g. Winter camp flyers are ready"}
                className="mt-1 block w-full rounded border border-j2s-ink/20 px-2 py-1.5 text-sm font-normal" />
            </label>
            <div>
              <span className="mb-1 block text-sm font-semibold text-j2s-ink">Message</span>
              {/* Any edit clears the last "Sent to ..." so it never sits over a new draft. */}
              <RichBodyEditor value={bodyHtml} onChange={(v) => { if (v !== bodyHtml) setDone(""); setBodyHtml(v); }} disabled={sending} rows={6} showPreview={false}
                placeholder={toProvider ? "What you need, by when, and why." : "Write your message."} />
            </div>
            <label className="flex items-center gap-2 text-sm text-j2s-ink">
              <input type="checkbox" className="h-4 w-4" checked={copyMe} disabled={sending} onChange={(e) => setCopyMe(e.target.checked)} />
              Email me a copy
            </label>
            <p className="text-xs text-j2s-ink/55">
              Sent as an email from enrops with your name on it. A reply goes straight to your email.
            </p>
            <div className="flex items-center justify-end gap-3">
              {missing && !sending && <span className="text-xs text-j2s-ink/55">{missing}</span>}
              <button type="button" onClick={onClose} disabled={sending} className="text-sm text-j2s-ink/60 hover:underline">Close</button>
              <button type="button" onClick={send} disabled={!!missing || sending}
                className="rounded-lg bg-j2s-purple px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                {sending ? "Sending…" : "Send"}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3">
            {sent === null ? <p className="text-sm text-j2s-ink/60">Loading…</p>
              : sent.length === 0 ? <p className="text-sm text-j2s-ink/70">No messages yet between you and {toName}.</p>
              : (
                <ul className="divide-y divide-j2s-ink/10">
                  {sent.map((m) => (
                    <li key={m.id} className="py-2">
                      <details>
                        <summary className="cursor-pointer text-sm">
                          <span className="font-semibold text-j2s-ink">{m.subject}</span>
                          <span className="block text-xs text-j2s-ink/55">
                            From {m.sender_name || m.sender_email} · {formatDate(localDateOf(m.created_at))}
                            {m.status === "failed" ? " · Didn't send" : m.status === "sending" ? " · Sending" : ""}
                          </span>
                        </summary>
                        {/* Stored as written; cleaned again before it is shown. */}
                        <div className="mt-2 rounded-lg bg-j2s-ink/[0.03] p-3 text-sm text-j2s-ink"
                          dangerouslySetInnerHTML={{ __html: sanitizeRichHtml(m.body_html) }} />
                        {/* A partner sees the provider's team by name, not each owner's and admin's address. */}
                        <div className="mt-1 text-xs text-j2s-ink/50">
                          To {toProvider && m.direction === "to_provider" ? `${orgName || "the provider"}'s team` : m.to_emails.join(", ")}
                        </div>
                      </details>
                    </li>
                  ))}
                </ul>
              )}
          </div>
        )}
      </div>
    </div>
  );
}
