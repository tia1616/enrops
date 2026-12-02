// /partner/:partnerId - one provider's safety record, as one partner sees it
// (spec v3 H2). Two tables, the way compliance tools present it (Jessica
// 2026-10-26: the business and the instructors in one table "is confusing"):
//   1. Documents: one row per document this partner requires, with its status,
//      expiry, "as of" and a View link. The partner reads the certificate
//      itself; nothing is typed off it (20261026b).
//   2. Instructors: one row per instructor at this partner's sites, one column
//      per required item. Each cell is a check and a date, or the spec v3 chip
//      word when something needs attention, plus its "as of"; click a cell for
//      the source and details.
// Both tables scroll sideways on a phone, first column frozen, rather than
// turning into cards. Only what this partner requires is shown
// (partner_requirements_for, 20261026a). The tables themselves are
// ProviderRecord.jsx, shared with the provider's own page for this partner.
//
// :partnerId is the partner row, which belongs to exactly one provider, so it
// names both "who is looking" and "whose record". The page shows nothing unless
// this login holds that grant (partner_portal_memberships); every read below is
// also refused by the database for anyone else.

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { canAddHostChecks, listPartnerInstructors, listPartnerRequirements, logPartnerPortalEvent } from "../../lib/partnerPortal.js";
import { listProviderDocuments, openDocumentInNewTab } from "../../lib/providerDocuments.js";
import { providerSummary, requiredKeys } from "../../lib/partnerPortalLogic.js";
import { PartnerShell, PartnerSignIn, NoAccess, useMemberships, todayIso, useRequirementsControl, settingsHref, partnerNamesOf } from "./partnerShared.jsx";
import { DocumentsTable, InstructorGrid, RecordSummary, RegistrationLine, RequirementsList } from "./ProviderRecord.jsx";
import PartnerDecision from "./PartnerDecision.jsx";
import EmailsSent from "./EmailsSent.jsx";
import PartnerMessageModal, { MessageButton } from "./PartnerMessageModal.jsx";
import { RecordTabRow, RecordTabPanel, RecordSection, SectionJumps, useRecordTab, alertFor } from "./RecordTabs.jsx";
import { decisionTag, worstAlert } from "../../lib/recordTabs.js";

// Three tabs (Jessica 2026-11-25: enrollment first, then "too many tabs").
// Since the partner menu (2026-12-01) this page is ONE provider's record:
// Safety record and Emails sent. Its classes are on Classes and its flyers on
// Flyers ("one place to do a thing"); the old tabs' #names (in emails already
// sent) still open the right place.
const PARTNER_TABS = ["safety", "emails"];
const PARTNER_TAB_ALIASES = { documents: "safety", instructors: "safety", decision: "safety" };
// Old links whose content moved to a menu page.
const MOVED = {
  "#classes": (id) => `/partner/classes#classes-${id}`,
  "#marketing": settingsHref,
  "#requirements": settingsHref,
};
// The jump row at the top of Safety record.
const SAFETY_SECTIONS = [
  { id: "documents", label: "Documents" }, { id: "instructors", label: "Instructors" }, { id: "decision", label: "Decision" },
];

export default function PartnerProviderDetail() {
  const { partnerId } = useParams();
  const navigate = useNavigate();
  const { user, authLoading, signOut, memberships, error } = useMemberships();
  // An old #classes / #marketing / #requirements link: that content moved.
  useEffect(() => {
    const to = MOVED[window.location.hash];
    if (partnerId && to) navigate(to(partnerId), { replace: true });
  }, [partnerId, navigate]);
  const m = useMemo(() => (memberships ?? []).find((x) => x.partner_id === partnerId) ?? null, [memberships, partnerId]);

  const [docs, setDocs] = useState(null);
  const [instructors, setInstructors] = useState(null);
  // undefined = loading, null = could not load (everything then counts as
  // required: a host sees too much rather than having a gap hidden).
  const [requirements, setRequirements] = useState(undefined);
  const [loadError, setLoadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [messaging, setMessaging] = useState(false); // the Message box (20261130a)
  const opening = useRef(false);
  const [tab, setTab] = useRecordTab(PARTNER_TABS, PARTNER_TAB_ALIASES,
    !!m && docs !== null && instructors !== null && requirements !== undefined);
  const [emailCount, setEmailCount] = useState(null);
  const [decision, setDecision] = useState(null);
  // What this login may change (20261119p); the changing itself is in Settings.
  const reqControl = useRequirementsControl(m?.partner_id ?? null);
  // A partner admin may enter checks it ran itself (Host-run, 20261202r).
  const [canAddChecks, setCanAddChecks] = useState(false);
  useEffect(() => {
    setCanAddChecks(false);
    if (!m) return;
    let cancelled = false;
    canAddHostChecks(m.partner_id).then((ok) => { if (!cancelled) setCanAddChecks(ok); });
    return () => { cancelled = true; };
  }, [m]);
  // After a check is added or removed: re-read the instructors (and their
  // checks). The page may have moved to another provider while it loaded, so
  // only the record still on screen takes the result.
  const shownPartner = useRef(null);
  shownPartner.current = m?.partner_id ?? null;
  async function reloadInstructors() {
    const id = m?.partner_id;
    if (!id) return;
    try {
      const rows = await listPartnerInstructors(id);
      if (shownPartner.current === id) setInstructors(rows);
    } catch (err) {
      if (shownPartner.current === id) setLoadError(`Couldn't load instructors: ${err?.message ?? "unknown error"}`);
    }
  }

  useEffect(() => {
    setDocs(null); setInstructors(null); setRequirements(undefined); setLoadError("");
    setEmailCount(null); setDecision(null);
    if (!m) return;
    let cancelled = false;
    // The view log: this partner opened this provider's record.
    logPartnerPortalEvent(m.partner_id, "portal_viewed");
    listProviderDocuments(m.organization_id)
      .then((d) => { if (!cancelled) setDocs(d.filter((x) => !x.partner_id || x.partner_id === m.partner_id)); })
      .catch((err) => { if (!cancelled) { setDocs([]); setLoadError(`Couldn't load documents: ${err?.message ?? "unknown error"}`); } });
    listPartnerInstructors(m.partner_id)
      .then((r) => { if (!cancelled) setInstructors(r); })
      .catch((err) => { if (!cancelled) { setInstructors([]); setLoadError(`Couldn't load instructors: ${err?.message ?? "unknown error"}`); } });
    listPartnerRequirements(m.partner_id)
      .then((r) => { if (!cancelled) setRequirements(r); })
      .catch(() => { if (!cancelled) setRequirements(null); });
    return () => { cancelled = true; };
  }, [m]);

  if (authLoading) return <PartnerShell><p className="py-24 text-center text-j2s-ink/60">Loading…</p></PartnerShell>;
  if (!user) return <PartnerShell><PartnerSignIn /></PartnerShell>;
  if (memberships === null) return <PartnerShell onSignOut={signOut}><p className="py-24 text-center text-j2s-ink/60">Loading…</p></PartnerShell>;
  if (memberships.length === 0) return <PartnerShell onSignOut={signOut}><NoAccess email={user.email} onSignOut={signOut} /></PartnerShell>;
  if (!m) {
    return (
      <PartnerShell onSignOut={signOut}>
        <p className="py-16 text-center text-j2s-ink/70">
          This record isn't shared with you. <Link to="/partner" className="font-semibold text-j2s-purple hover:underline">See your providers</Link>
        </p>
      </PartnerShell>
    );
  }

  const today = todayIso();
  const orgName = m.organization_name;
  const loading = docs === null || instructors === null || requirements === undefined;
  const s = loading ? null : providerSummary({
    docs, instructors, partnerId: m.partner_id, orgName, today, required: requiredKeys(requirements),
  });

  async function open(d) {
    // A second tap while the file is on its way would sign and log it twice.
    if (opening.current) return;
    opening.current = true;
    setOpenError("");
    try {
      const problem = await openDocumentInNewTab(d.storage_path, {
        onOpened: () => logPartnerPortalEvent(m.partner_id, "document_opened", d.id),
      });
      if (problem) setOpenError(problem);
    } finally {
      opening.current = false;
    }
  }

  return (
    <PartnerShell onSignOut={signOut} feedbackOrg={{ id: m.organization_id }}
      menu={{ partnerName: partnerNamesOf(memberships), email: user.email, ennieOrg: { id: m.organization_id } }}>
      <Link to="/partner" className="text-sm text-j2s-ink/60 hover:underline">← Home</Link>
      <div className="mt-2 text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{m.partner_name}</div>
      {/* Message button beside the name (20261130a): where a vendor profile puts "Send message". */}
      <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold text-j2s-ink">{orgName}</h1>
        <MessageButton name={orgName || "them"} onClick={() => setMessaging(true)} />
      </div>
      {messaging && (
        <PartnerMessageModal partnerId={m.partner_id} direction="to_provider" orgName={orgName} partnerName={m.partner_name}
          onClose={() => setMessaging(false)} />
      )}
      <RegistrationLine orgId={m.organization_id} />
      {/* Their classes and flyers live in the menu; one tap from here. */}
      <p className="mt-2 text-sm">
        <Link to={`/partner/classes#classes-${m.partner_id}`} className="font-semibold text-j2s-purple hover:underline">Their classes →</Link>
        <span aria-hidden="true" className="px-2 text-j2s-ink/30">·</span>
        <Link to={`/partner/flyers#flyers-${m.partner_id}`} className="font-semibold text-j2s-purple hover:underline">Their flyers →</Link>
      </p>

      {(error || loadError || openError) && <p className="error-text mt-4">{error || loadError || openError}</p>}

      {loading ? (
        <p className="mt-8 text-j2s-ink/60">Loading…</p>
      ) : (
        <>
          <RecordSummary s={s} />
          {(requirements === null || requirements?.length === 0) && (
            <p className="mt-2 text-xs text-j2s-ink/50">Showing every standard requirement: your list couldn't be loaded just now.</p>
          )}

          {/* One section per tab; the summary above shows on every tab
              (RecordTabs.jsx). */}
          <RecordTabRow
            sticky
            active={tab} onChange={setTab}
            tabs={[
              {
                // Documents, instructors, requirements, decision: one dot for the worst.
                id: "safety", label: "Safety record", tag: decisionTag(decision)?.text,
                alert: worstAlert(
                  alertFor(s.business.map((b) => b.badge)),
                  s.instructors.total ? alertFor([s.instructors.badge]) : null,
                  decisionTag(decision)?.alert ?? null,
                ),
              },
              { id: "emails", label: "Emails sent", count: emailCount },
            ]}
          />

          {/* Safety record (2026-11-25 regroup): what were the Documents,
              Instructors, Requirements and Decision tabs, top to bottom. */}
          <RecordTabPanel id="safety" active={tab}>
            <SectionJumps sections={SAFETY_SECTIONS} onJump={setTab} />
            <RecordSection id="documents">
              <RequirementsList requirements={requirements} />
              {/* Changing the list is a Settings job (the partner menu, 2026-12-01). */}
              {reqControl?.can_edit && (
                <Link to={settingsHref(m.partner_id)} className="mt-2 inline-block text-sm font-semibold text-j2s-purple hover:underline">
                  Change what you require →
                </Link>
              )}
              <DocumentsTable s={s} orgName={orgName} today={today} onOpen={open} />
            </RecordSection>
            <RecordSection id="instructors">
              {/* Keyed on the partner: a picked cell must never carry over to
                  another provider's record. */}
              <InstructorGrid
                key={m.partner_id} s={s} instructors={instructors} orgName={orgName} today={today}
                hostChecks={canAddChecks ? { partnerId: m.partner_id, onChanged: reloadInstructors } : null}
              />
            </RecordSection>
            <RecordSection id="decision">
              <PartnerDecision key={`decision:${m.partner_id}`} partnerId={m.partner_id} onLatest={setDecision} />
            </RecordSection>
          </RecordTabPanel>

          <RecordTabPanel id="emails" active={tab}>
            <EmailsSent key={`emails:${m.partner_id}`} partnerId={m.partner_id} orgName={orgName} onCount={setEmailCount} />
          </RecordTabPanel>
        </>
      )}
    </PartnerShell>
  );
}
