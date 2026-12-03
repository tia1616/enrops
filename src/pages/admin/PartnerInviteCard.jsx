// Invite first (Jessica 2026-12-03: "that should be the first thing i see when
// i click on a new partner in the partner portal - the ability to invite them
// to join"). Shown at the top of a partner's page while no one there can log
// in. It is a shortcut, not a second path: it gives the person an Admin login
// that sees every site (grantPortalAccess) and sends the same sign-in email as
// "Send sign-in link" (sendPartnerSignInLink), personal note included. Anything
// finer (a Viewer, only some sites) stays in People & emails.
//
// Pick an existing contact, or type a new email (Jessica 2026-12-03: "make it
// so providers can type in an email address"). A login always hangs off a
// contact, so a new email is saved as a contact for the partner first (the same
// row Locations shows), then invited.
//
// Emails a real person, so it always asks first.

import { useEffect, useState } from "react";
import { listPortalAccess, listGrantableContacts, grantPortalAccess, sendPartnerSignInLink, addPartnerContact } from "../../lib/partnerPortal.js";
import { contactsWithoutAccess } from "../../lib/partnerPortalLogic.js";

const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const BRIGHT = "#5847C9";
const NEW = "__new__";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const input = { width: "100%", padding: "10px 12px", border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 14, color: INK, background: "#fff", fontFamily: "inherit", boxSizing: "border-box" };

/** Renders nothing once anyone at the partner has a login (or while loading). */
export default function PartnerInviteCard({ org, partner, onInvited, onMessage }) {
  const [state, setState] = useState(null); // null = loading | { grants, contacts }
  const [contactId, setContactId] = useState("");
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    try {
      const [g, c] = await Promise.all([listPortalAccess(org.id), listGrantableContacts(org.id)]);
      const grants = g.filter((x) => x.partner_id === partner.id);
      const contacts = contactsWithoutAccess(c.filter((x) => x.partner_id === partner.id), grants);
      setState({ grants, contacts });
      setContactId(contacts.length === 0 ? NEW : contacts.length === 1 ? contacts[0].id : "");
    } catch {
      setState({ grants: null, contacts: [] }); // couldn't tell: show nothing here
    }
  }
  useEffect(() => { if (org?.id) load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [org?.id, partner.id]);

  if (!state || state.grants === null || state.grants.length > 0 || partner.inactive) return null;

  const isNew = contactId === NEW;
  const typed = newEmail.trim().toLowerCase();
  // A typed email that is already a contact here is that contact, not a second row.
  const existingForTyped = isNew ? state.contacts.find((c) => (c.contact_email || "").trim().toLowerCase() === typed) ?? null : null;
  const person = isNew
    ? (existingForTyped ?? (EMAIL_RE.test(typed) ? { id: null, contact_name: newName.trim() || null, contact_email: typed } : null))
    : state.contacts.find((c) => c.id === contactId) ?? null;

  async function invite() {
    if (!person || busy) return;
    const email = (person.contact_email || "").trim();
    const name = person.contact_name || email;
    const adds = person.id ? "" : ` They'll automatically be added to ${partner.partner_name}'s contacts in Locations.`;
    const withNote = note.trim() ? `\n\nYour note goes with it:\n"${note.trim().slice(0, 300)}${note.trim().length > 300 ? "..." : ""}"` : "";
    if (!window.confirm(`Invite ${name} (${email}) to see ${partner.partner_name}'s page? They get an Admin login that sees every site, and a sign-in email now.${adds}${withNote}`)) return;
    setBusy(true); setError("");
    // Up to three steps: save the contact, give access, then email. If the email
    // fails, the access stays (a retry here would be refused as a duplicate), so
    // say so and hand over to "Send sign-in link" in People & emails.
    let id = person.id;
    if (!id) {
      try {
        id = await addPartnerContact(org.id, partner.id, { name: person.contact_name, email });
      } catch (err) {
        setError(`Couldn't save the contact: ${err?.message ?? "unknown error"}`);
        setBusy(false);
        return;
      }
    }
    try {
      await grantPortalAccess(org.id, id, "host_admin", null);
    } catch (err) {
      setError(person.id
        ? `Couldn't give access: ${err?.message ?? "unknown error"}`
        : `Saved ${email} as a contact, but couldn't give access (${err?.message ?? "unknown error"}). Try Send invitation again.`);
      setBusy(false);
      if (!person.id) load(); // the new contact was saved: pick it from the list now
      return;
    }
    try {
      const outcome = await sendPartnerSignInLink(org, email, note);
      if (outcome === "sent") onMessage?.(`Invitation sent to ${email}.`);
      else if (outcome === "suppressed_on_staging") onMessage?.("Access given. Not emailed: this is the staging site, which only emails test inboxes.");
      else onMessage?.("Access given, but the email couldn't be confirmed. Check People & emails.");
    } catch (err) {
      onMessage?.(`Access given, but the email didn't send (${err?.message ?? "unknown error"}). Use Send sign-in link in People & emails.`);
    } finally {
      setBusy(false);
      onInvited?.(); // reloads the logins list and this card (which then hides)
    }
  }

  const blocked = !person || busy;
  return (
    <section style={{ marginTop: 12, marginBottom: 4, background: "#faf9ff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "16px 20px" }}>
      <div style={{ fontSize: 16, fontWeight: 700, color: INK }}>Invite {partner.partner_name}</div>
      <div style={{ fontSize: 13.5, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
        No one at {partner.partner_name} can log in yet. Invite someone to see their classes, rosters and your safety record.
      </div>
      {error && <div role="alert" style={{ marginTop: 10, padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, color: "#991b1b", fontSize: 13 }}>{error}</div>}
      <div style={{ marginTop: 12, display: "grid", gap: 10, maxWidth: 600 }}>
        {state.contacts.length > 0 && (
          <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={input} aria-label="Who to invite">
            {state.contacts.length > 1 && <option value="">Choose a person</option>}
            {state.contacts.map((c) => <option key={c.id} value={c.id}>{c.contact_name ? `${c.contact_name} (${c.contact_email})` : c.contact_email}</option>)}
            <option value={NEW}>Someone else (type their email)</option>
          </select>
        )}
        {isNew && (
          <>
            <input type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="Their email" aria-label="Their email" style={input} autoComplete="off" />
            <input type="text" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Their name (optional)" aria-label="Their name (optional)" style={input} autoComplete="off" />
            <div style={{ fontSize: 12.5, color: MUTED, lineHeight: 1.5 }}>
              {existingForTyped
                ? `${existingForTyped.contact_name || existingForTyped.contact_email} is already a contact here; we'll invite them.`
                : `This person will automatically be added to ${partner.partner_name}'s contacts in Locations, so they also get the class roster emails.`}
            </div>
          </>
        )}
        <textarea
          value={note} maxLength={1000} rows={3} onChange={(e) => setNote(e.target.value)} aria-label="Personal note (optional)"
          placeholder="Personal note (optional). Goes at the top of the email."
          style={{ ...input, lineHeight: 1.5 }}
        />
        <div>
          <button
            type="button" onClick={invite} disabled={blocked}
            style={{ padding: "10px 18px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 8, fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: blocked ? "not-allowed" : "pointer", opacity: blocked ? 0.5 : 1 }}
          >
            {busy ? "Sending…" : "Send invitation"}
          </button>
        </div>
      </div>
    </section>
  );
}
