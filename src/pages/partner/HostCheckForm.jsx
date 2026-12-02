// A partner enters a check it ran itself on a provider's instructor ("Host-run",
// spec v3; 20261202r). Happy Valley runs its own background checks, so its
// admins record the result here and the instructor's row reads Host-run
// instead of a gap. The DATE only: the report stays with the partner (it
// carries private details), the same rule as every check on the record.
//
// Shown only to a host_admin of the partner (partner_can_add_checks), only on
// instructors who agreed to share. add_host_check / remove_host_check decide
// again in the database.

import { useState } from "react";
import { addHostCheck, removeHostCheck } from "../../lib/partnerPortal.js";

const KINDS = [
  { key: "background_check", label: "Background check" },
  { key: "fingerprint_clearance", label: "Fingerprinting" },
];

/** What is wrong with the form, in one sentence, or "" when it can be saved. */
export function hostCheckProblem(f, today) {
  if (!f.check_type) return "Choose what you ran.";
  if (!f.completed_on) return "Enter the date it was completed.";
  if (f.completed_on > today) return "The completed date can't be in the future.";
  if (f.expires_on && f.expires_on < f.completed_on) return "The good-until date is before the completed date.";
  return "";
}

export default function HostCheckForm({ partnerId, instructor, name, today, onCancel, onSaved }) {
  const [f, setF] = useState({ check_type: "background_check", completed_on: "", expires_on: "" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (saving) return;
    const problem = hostCheckProblem(f, today);
    if (problem) { setError(problem); return; }
    setSaving(true);
    setError("");
    try {
      await addHostCheck(partnerId, instructor.instructor_id, f);
      await onSaved?.();
    } catch (err) {
      setError(err?.message || "Couldn't save. Try again.");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="rounded-xl border border-j2s-ink/10 bg-[#FBFBFB] p-3 text-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-semibold text-j2s-ink">A check you ran for {name}</span>
        <button type="button" onClick={onCancel} className="text-xs font-semibold text-j2s-ink/50 hover:underline">Cancel</button>
      </div>
      <fieldset className="flex flex-wrap gap-x-5 gap-y-1">
        <legend className="mb-1 text-xs font-semibold text-j2s-ink/70">What you ran</legend>
        {KINDS.map((k) => (
          <label key={k.key} className="flex items-center gap-2 py-1 text-j2s-ink">
            <input
              type="radio" name={`host-check-${instructor.instructor_id}`} value={k.key}
              checked={f.check_type === k.key} onChange={() => setF({ ...f, check_type: k.key })}
            />
            {k.label}
          </label>
        ))}
      </fieldset>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs font-semibold text-j2s-ink/70">Date completed</span>
          <input
            type="date" className="input-field mt-1" max={today} required
            value={f.completed_on} onChange={(e) => setF({ ...f, completed_on: e.target.value })}
          />
        </label>
        <label className="block">
          <span className="text-xs font-semibold text-j2s-ink/70">Good until (optional)</span>
          <input
            type="date" className="input-field mt-1" min={f.completed_on || undefined}
            value={f.expires_on} onChange={(e) => setF({ ...f, expires_on: e.target.value })}
          />
        </label>
      </div>
      <p className="mt-2 text-xs text-j2s-ink/55">
        Only the dates are saved. Keep the report itself with you. {name}&apos;s row will read Host-run, and their provider sees it too.
      </p>
      {error && <p role="alert" className="error-text mt-2">{error}</p>}
      <button type="submit" disabled={saving} className="btn-j2s-primary mt-3">
        {saving ? "Saving…" : "Save check"}
      </button>
    </form>
  );
}

/** "Remove this check", for the partner that entered it. */
export function RemoveHostCheck({ id, label, onRemoved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    if (busy) return;
    if (!window.confirm(`Remove "${label}"? The row goes back to what the provider has on file.`)) return;
    setBusy(true);
    setError("");
    try {
      await removeHostCheck(id);
      await onRemoved?.();
    } catch (err) {
      setError(err?.message || "Couldn't remove. Try again.");
      setBusy(false);
    }
  }
  return (
    <div className="mt-2">
      <button type="button" onClick={remove} disabled={busy} className="text-xs font-semibold text-red-700 hover:underline">
        {busy ? "Removing…" : "Remove this check"}
      </button>
      {error && <p role="alert" className="error-text mt-1">{error}</p>}
    </div>
  );
}
