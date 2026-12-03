// On a school district's partner page (20261203b): which of your districts this
// partner record IS, and the schools that then leave agreements and insurance to
// it. One field, set once per district; every school whose site (Locations) is
// in that district follows. The schools are never linked one by one: a site's
// district already says where it belongs.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listGroupingDistricts, listSchoolsInDistrict, setPartnerDistrict } from "../../lib/partnerPortal.js";

const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const BRIGHT = "#5847C9";

export default function PartnerDistrictLink({ org, partner, canManage, onChanged, onMessage }) {
  const [districts, setDistricts] = useState(null);
  const [schools, setSchools] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const districtId = partner.district_id ?? "";

  useEffect(() => {
    let cancelled = false;
    listGroupingDistricts(org.id)
      .then((d) => { if (!cancelled) setDistricts(d); })
      .catch((err) => { if (!cancelled) { setDistricts([]); setError(`Couldn't load your districts: ${err?.message ?? "unknown error"}`); } });
    return () => { cancelled = true; };
  }, [org.id]);

  useEffect(() => {
    let cancelled = false;
    setSchools(null);
    if (!districtId) { setSchools([]); return undefined; }
    listSchoolsInDistrict(org.id, districtId)
      .then((s) => { if (!cancelled) setSchools(s.filter((x) => x.id !== partner.id)); })
      .catch(() => { if (!cancelled) setSchools([]); });
    return () => { cancelled = true; };
  }, [org.id, districtId, partner.id]);

  async function change(next) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await setPartnerDistrict(org.id, partner.id, next);
      onMessage?.(next ? "District linked. Its schools now leave agreements and insurance to it." : "District unlinked.");
      onChanged?.(next || null);
    } catch (err) {
      // 23505: another partner record is already this district.
      setError(err?.code === "23505"
        ? "Another partner is already linked to that district."
        : `Couldn't save: ${err?.message ?? "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }

  const name = (districts ?? []).find((d) => d.id === districtId)?.name;

  return (
    <section style={{ marginTop: 12, background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 20px" }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>Which district is this?</div>
      <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.5, maxWidth: 620 }}>
        Schools whose site is in this district leave agreements and insurance to {partner.partner_name}, and follow its instructor checks.
      </div>
      {error && <div role="alert" style={{ marginTop: 8, fontSize: 13, color: "#991b1b" }}>{error}</div>}
      {canManage ? (
        <select
          value={districtId} disabled={busy || districts === null} onChange={(e) => change(e.target.value)}
          aria-label="District"
          style={{ marginTop: 10, width: "100%", maxWidth: 360, padding: "9px 12px", border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 14, fontFamily: "inherit", background: "#fff" }}
        >
          <option value="">Not linked</option>
          {(districts ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      ) : (
        <div style={{ marginTop: 8, fontSize: 14, color: INK }}>{name ?? "Not linked"}</div>
      )}
      {districtId && schools && (
        <div style={{ marginTop: 10, fontSize: 13, color: MUTED, lineHeight: 1.6 }}>
          {schools.length === 0
            ? "No school partners have a site in this district yet."
            : <>Schools in it ({schools.length}):{" "}
                {schools.map((s, i) => (
                  <span key={s.id}>{i > 0 && ", "}<Link to={`/admin/partner-documents/${s.id}`} style={{ color: BRIGHT }}>{s.partner_name}</Link></span>
                ))}
              </>}
        </div>
      )}
    </section>
  );
}
