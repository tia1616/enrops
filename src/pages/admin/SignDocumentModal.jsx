// Sign a document a partner sent for signature (20261203a, partner portal
// step 6). One signer: an owner or admin of the provider.
//
// The established e-sign shape (DocuSign, Dropbox Sign, and our own contractor
// agreement, onboarding Screen4Agreement): read the document, type your full
// name, tick one statement, sign. The server writes the statement onto the
// signature page; signaturePage.test.ts checks the sentence here matches
// signatureStatement() there word for word.
//
// After signing, the signed copy (the original plus a signature page) is the
// document's current file and the file as sent stays under Earlier versions.

import { useState } from "react";
import ModalShell from "../../components/ModalShell.jsx";
import { signProviderDocument } from "../../lib/providerDocuments.js";

const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const BRIGHT = "#5847C9";
const input = { width: "100%", padding: "10px 12px", border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 16, color: INK, background: "#fff", fontFamily: "inherit", boxSizing: "border-box" };
const linkBtn = { background: "none", border: "none", padding: 0, color: BRIGHT, fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", textDecoration: "underline" };

export default function SignDocumentModal({ doc, orgName, partnerName, onOpen, onClose, onSigned }) {
  const [name, setName] = useState("");
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState(false);
  const typed = name.replace(/\s+/g, " ").trim();
  const ready = typed.length >= 2 && agree && !busy;
  const partner = partnerName || "The partner";

  async function sign(e) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true); setError("");
    try {
      await signProviderDocument(doc, typed);
      await onSigned();
    } catch (err) {
      setError(err?.message || "Couldn't sign it just now. Please try again.");
      setBusy(false);
    }
  }

  return (
    <ModalShell title="Review and sign" onClose={busy ? () => {} : onClose} maxWidth={560}>
      <form onSubmit={sign} style={{ padding: 20 }}>
        <div style={{ fontSize: 13, color: MUTED }}>{partner} sent this for you to sign</div>
        <div style={{ fontSize: 17, fontWeight: 700, color: INK, marginTop: 2 }}>{doc.title || "Document"}</div>
        <div style={{ marginTop: 10, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" style={linkBtn} onClick={() => { setOpened(true); onOpen(doc); }}>Open the document</button>
          <span style={{ fontSize: 12.5, color: MUTED }}>{opened ? "Opened in a new tab." : "Read it before you sign."}</span>
        </div>

        <label htmlFor="sign-name" style={{ display: "block", fontSize: 13, fontWeight: 600, color: INK, marginTop: 20, marginBottom: 6 }}>Your full name</label>
        <input id="sign-name" type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} style={input} disabled={busy} />
        {typed && (
          <div aria-hidden="true" style={{ marginTop: 8, fontFamily: "'Brush Script MT', 'Segoe Script', cursive", fontSize: 26, color: INK, borderBottom: `1px solid ${RULE}`, paddingBottom: 4 }}>
            {typed}
          </div>
        )}

        <label style={{ display: "flex", gap: 10, alignItems: "flex-start", marginTop: 18, fontSize: 14, color: INK, lineHeight: 1.5, cursor: "pointer" }}>
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={busy} style={{ marginTop: 4 }} />
          <span>{`I have read this document and I sign it on behalf of ${orgName}. My typed name is my signature.`}</span>
        </label>

        <p style={{ fontSize: 12.5, color: MUTED, lineHeight: 1.5, marginTop: 14 }}>
          enrops adds a signature page to the end of the PDF with your name, the date and time, and where it was signed from.
          The signed copy replaces this one for you and {partner}, who gets an email. The file as sent stays under Earlier versions.
        </p>

        {error && <div role="alert" style={{ marginTop: 12, padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, color: "#991b1b", fontSize: 13 }}>{error}</div>}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
          <button type="button" onClick={onClose} disabled={busy}
            style={{ padding: "9px 16px", background: "#fff", color: INK, border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }}>
            Not now
          </button>
          <button type="submit" disabled={!ready}
            style={{ padding: "9px 18px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 8, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: ready ? "pointer" : "not-allowed", opacity: ready ? 1 : 0.5 }}>
            {busy ? "Signing…" : "Sign"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
