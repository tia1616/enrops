// On a school district's partner page (20261203b): the schools that leave their
// insurance to this district. The district is matched BY NAME automatically
// (Jessica 2026-12-03: "it's redundant to choose the district when the district
// is already there on the page"), so a linked district shows only its schools.
// The picker appears only when no district in Locations has a matching name.
// Schools are never linked one by one: a site's district already says where it
// belongs.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listGroupingDistricts, listDistrictSchools, setPartnerDistrict } from "../../lib/partnerPortal.js";

const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const BRIGHT = "#5847C9";

export default function PartnerDistrictLink({ org, partner, canManage, onChanged, onMessage }) {
  const districtId = partner.district_id ?? "";
  const [districts, setDistricts] = useState(null);
  const [schools, setSchools] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The district list is only needed to pick one, i.e. when no name matched.
  useEffect(() => {
    if (districtId || !canManage) return undefined;
    let cancelled = false;
    listGroupingDistricts(org.id)
      .then((d) => { if (!cancelled) setDistricts(d); })
      .catch((err) => { if (!cancelled) { setDistricts([]); setError(`Couldn't load your districts: ${err?.message ?? "unknown error"}`); } });
    return () => { cancelled = true; };
  }, [org.id, districtId, canManage]);

  useEffect(() => {
    let cancelled = false;
    setSchools(null);
    if (!districtId) { setSchools([]); return undefined; }
    listDistrictSchools(partner.id)
      .then((s) => { if (!cancelled) setSchools(s); })
      .catch(() => { if (!cancelled) setSchools("error"); });
    return () => { cancelled = true; };
  }, [districtId, partner.id]);

  async function pick(next) {
    if (busy || !next) return;
    setBusy(true); setError("");
    try {
      await setPartnerDistrict(org.id, partner.id, next);
      onMessage?.("District linked. Its schools now leave insurance to it.");
      onChanged?.(next);
    } catch (err) {
      // 23505: another partner record is already this district.
      setError(err?.code === "23505"
        ? "Another partner is already linked to that district."
        : `Couldn't save: ${err?.message ?? "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }

  const box = { marginTop: 12, background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 20px" };

  if (districtId) {
    return (
      <section style={box}>
        <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>Schools in this district</div>
        <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.5, maxWidth: 620 }}>
          These schools leave insurance to {partner.partner_name}. They still ask for the usual instructor checks, plus any checks {partner.partner_name} adds.
        </div>
        {schools === null ? null : (
          <div style={{ marginTop: 10, fontSize: 13, color: MUTED, lineHeight: 1.6 }}>
            {schools === "error"
              ? "Couldn't load the schools. Refresh to try again."
              : schools.length === 0
              ? "No school partners have all their sites in this district yet."
              : schools.map((s, i) => (
                  <span key={s.id}>{i > 0 && ", "}<Link to={`/admin/partner-documents/${s.id}`} style={{ color: BRIGHT }}>{s.partner_name}</Link></span>
                ))}
          </div>
        )}
      </section>
    );
  }

  return (
    <section style={box}>
      <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>Which district is this?</div>
      <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.5, maxWidth: 620 }}>
        We couldn't match {partner.partner_name} to one district in Locations by name, so its schools still look after their own insurance.
        {canManage ? " Pick the district it is, and its schools will follow it." : ""}
      </div>
      {error && <div role="alert" style={{ marginTop: 8, fontSize: 13, color: "#991b1b" }}>{error}</div>}
      {canManage && (
        <select
          value="" disabled={busy || districts === null} onChange={(e) => pick(e.target.value)}
          aria-label="District"
          style={{ marginTop: 10, width: "100%", maxWidth: 360, padding: "9px 12px", border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 14, fontFamily: "inherit", background: "#fff" }}
        >
          <option value="">Choose a district</option>
          {(districts ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      )}
    </section>
  );
}
