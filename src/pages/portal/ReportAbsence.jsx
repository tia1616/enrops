// "Report an absence" on the family's Home tab. The database says which class
// days can be reported (my_absence_days) and the same rule is checked again on
// save; whoever is teaching is emailed by the family-access function.
import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase.js';
import { formatCalendarDate } from '../../lib/programSchedule.js';

const SORRY = 'Sorry, that didn’t work. Please try again.';
const FIRST = 6;
const keyOf = (r) => `${r.registration_id}|${r.session_date}`;
const dayOf = (iso) => formatCalendarDate(iso, { weekday: 'short', month: 'short', day: 'numeric' });

export default function ReportAbsence({ orgId, orgName }) {
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { ok, text }

  const load = useCallback(async () => {
    if (!orgId) return;
    const { data, error } = await supabase.rpc('my_absence_days', { p_org_id: orgId });
    if (error) console.warn('[absence] could not load:', error.message);
    else setRows(data || []);
    return error ? null : data || [];
  }, [orgId]);
  useEffect(() => { load(); }, [load]);

  if (!rows?.length) return null;
  const out = rows.filter((r) => r.absent);
  // Anything already reported is always in view, so it can always be taken back.
  const shown = all ? rows : rows.filter((r, i) => i < FIRST || r.absent);

  async function send(items, absent, key) {
    if (busy) return;
    setBusy(key); setMsg(null);
    const unsent = { ok: false, text: `Saved, but we couldn’t email the instructor. Please let ${orgName} know too.` };
    let failed = null;
    try {
      const { data, error } = await supabase.functions.invoke('family-access', {
        body: {
          action: 'absence', absent, note: absent ? note.trim() : '',
          items: items.map((r) => ({ registration_id: r.registration_id, date: r.session_date })),
        },
      });
      if (error || !data?.ok) {
        const detail = await error?.context?.json?.().catch(() => null);
        failed = detail?.error || SORRY;
      } else {
        setMsg(data.missed ? unsent
          : data.unchanged ? { ok: true, text: 'Nothing to change. Someone in your family already did this.' }
          : { ok: true, text: absent ? 'Thanks for letting us know. We’ve passed it on.' : 'Got it. We’ve let them know to expect your child.' });
      }
    } catch {
      failed = SORRY;
    }
    const now = await load();
    // A lost connection can follow a save that worked. What is on file decides.
    if (failed) {
      const saved = now && items.every((i) => now.find((r) => keyOf(r) === keyOf(i))?.absent === absent);
      setMsg(saved ? unsent : { ok: false, text: failed });
      if (!saved) { setBusy(''); return; }
    }
    if (absent) { setPicked(new Set()); setNote(''); }
    setBusy('');
  }

  const chosen = rows.filter((r) => !r.absent && picked.has(keyOf(r)));
  function toggle(k) {
    setMsg(null);
    setPicked((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  }

  return (
    <div className="overflow-hidden rounded-2xl border-2 border-j2s-purple/20 bg-white shadow-card">
      <button type="button" aria-expanded={open} onClick={() => { setOpen((v) => !v); setMsg(null); }}
        className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition hover:bg-j2s-purple/[0.03]">
        <span className="min-w-0">
          <span className="block font-bold text-j2s-purple">Report an absence</span>
          <span className="mt-0.5 block text-sm text-j2s-ink/70">
            {open ? 'Which class will they miss?'
              : out.length ? out.map((r) => `${r.first_name} is out ${dayOf(r.session_date)}`).join('; ')
              : 'Let the instructor know your child won’t be there'}
          </span>
        </span>
        <span className="shrink-0 rounded-full bg-j2s-purple px-3.5 py-1.5 text-xs font-bold text-white">
          {open ? 'Close' : out.length ? 'View or change' : 'Report'}
        </span>
      </button>

      {open && (
        <div className="border-t border-j2s-purple/10 px-5 py-4">
          <ul className="divide-y divide-j2s-purple/10">
            {shown.map((r) => {
              const k = keyOf(r);
              const text = (
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold text-j2s-ink">{r.first_name} &middot; {dayOf(r.session_date)}</span>
                  <span className="block text-sm text-j2s-ink/70">
                    {r.class_name}{r.site ? ` at ${r.site}` : ''}{r.start_time ? ` · ${r.start_time}` : ''}
                  </span>
                </span>
              );
              return (
                <li key={k} className="py-1">
                  {r.absent ? (
                    <div className="flex min-h-[44px] flex-wrap items-center gap-x-3 py-1.5">
                      {text}
                      <span className="text-sm font-semibold text-j2s-orange-dark">Out</span>
                      <button type="button" disabled={!!busy} onClick={() => send([r], false, k)}
                        className="min-h-[44px] px-1 text-sm font-semibold text-j2s-purple hover:underline disabled:opacity-50">
                        {busy === k ? 'Saving…' : 'They’re coming'}
                      </button>
                    </div>
                  ) : (
                    <label className="flex min-h-[44px] cursor-pointer items-center gap-3 py-1.5">
                      <input type="checkbox" checked={picked.has(k)} disabled={!!busy} onChange={() => toggle(k)}
                        className="h-5 w-5 shrink-0 accent-j2s-purple" />
                      {text}
                    </label>
                  )}
                </li>
              );
            })}
          </ul>
          {rows.length > shown.length && (
            <button type="button" onClick={() => setAll(true)} className="min-h-[44px] text-sm font-semibold text-j2s-purple hover:underline">
              Show later dates
            </button>
          )}
          {chosen.length > 0 && (
            <div className="mt-3">
              <label className="label-field" htmlFor="absence-note">Note for the instructor (optional)</label>
              <input id="absence-note" className="input-field" maxLength={300} value={note} disabled={!!busy}
                autoComplete="off" onChange={(e) => setNote(e.target.value)} />
              <button type="button" disabled={!!busy} onClick={() => send(chosen, true, 'report')}
                className="mt-3 min-h-[44px] w-full rounded-xl bg-j2s-purple px-5 py-2.5 font-semibold text-white hover:bg-j2s-purple/90 disabled:opacity-50 sm:w-auto">
                {busy === 'report' ? 'Sending…' : chosen.length > 1 ? `Report ${chosen.length} absences` : 'Report absence'}
              </button>
            </div>
          )}
          {msg && (
            <p role={msg.ok ? 'status' : 'alert'} className={`mt-3 text-sm font-semibold ${msg.ok ? 'text-j2s-purple' : 'text-j2s-orange-dark'}`}>{msg.text}</p>
          )}
        </div>
      )}
    </div>
  );
}
