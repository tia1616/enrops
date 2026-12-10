// "Other parent's login" in Settings: the parent who registered the children
// gives another parent their own sign-in, sends it again, or takes it away
// (20261210a). One card per PERSON and one email, whichever children they share.
//
// Only a child's own parent sees them here: a child somebody else shared with
// you is not yours to share on. The rules (not your own email, not somebody on
// the do-not-release list) are the database's; its sentences are shown as they come.
import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { pickupChildren } from '../../lib/parentHome.js';
import { groupLogins, nameList, suggestParents } from '../../lib/otherParents.js';
import { emailIsValid, EMAIL_LOOKS_WRONG } from '../../lib/validation.js';

const SORRY = 'Sorry, that didn’t work. Please try again.';
const OUTLINE = 'min-h-[44px] rounded-xl border-2 border-j2s-purple/30 px-4 py-2 font-semibold text-j2s-purple hover:bg-j2s-purple-soft/30';
const LINK = 'min-h-[44px] text-sm font-semibold text-j2s-purple hover:underline disabled:opacity-50';

export default function OtherParentSettings({ parentId, enrollments }) {
  const { user } = useAuth();
  const [data, setData] = useState(null); // { own: [{ id, guardian, restricted }], rows }; null = not loaded (or could not be)
  const [form, setForm] = useState(null); // { first_name, last_name, email, kidIds, options: the children to choose from }
  const [removing, setRemoving] = useState(null); // { email, ids: [student_parents.id] }
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { at: email of the card it is about, done, error }

  const bottom = useRef(null);
  // The form opens under every card, which on a phone is off the screen.
  const opened = form?.openedAt;
  useEffect(() => { if (opened) bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [opened]);

  const shown = pickupChildren(enrollments);
  const idKey = shown.map((k) => k.id).join(',');

  const load = useCallback(async () => {
    if (!parentId || !idKey) return;
    const ids = idKey.split(',');
    const [st, con, sp] = await Promise.all([
      supabase.from('students').select('id').eq('parent_id', parentId).in('id', ids),
      supabase.from('student_contacts').select('student_id, role, first_name, last_name, email')
        .in('student_id', ids).in('role', ['guardian', 'do_not_release']).order('sort_order'),
      supabase.from('student_parents')
        .select('id, student_id, invited_first_name, invited_last_name, invited_email, sent_at, accepted_at')
        .in('student_id', ids).is('removed_at', null).order('created_at'),
    ]);
    // Without the contacts we could not say who to leave unticked.
    const err = st.error || sp.error || con.error;
    if (err) {
      console.warn('[other parent] could not load:', err.message);
      return;
    }
    const contact = (id, role) => (con.data || []).find((c) => c.student_id === id && c.role === role);
    const own = (st.data || []).map((s) => ({ id: s.id, guardian: contact(s.id, 'guardian'), restricted: !!contact(s.id, 'do_not_release') }));
    setData({ own, rows: (sp.data || []).filter((r) => own.some((o) => o.id === r.student_id)) });
  }, [parentId, idKey]);
  useEffect(() => { load(); }, [load]);

  const kids = shown.map((k) => ({ ...k, own: data?.own.find((o) => o.id === k.id) })).filter((k) => k.own)
    .map((k) => ({
      id: k.id, guardian: k.own.guardian, restricted: k.own.restricted,
      label: k.className ? `${k.student.first_name} (${k.className})` : k.student.first_name || 'Your child',
    }));
  if (!kids.length) return null;
  const namesOf = (ids) => nameList(kids.filter((k) => ids.includes(k.id)).map((k) => k.label));
  const people = groupLogins(data.rows);
  const suggested = suggestParents(kids, data.rows, user?.email);

  function start(p) {
    setMsg(null); setRemoving(null);
    const options = p?.options ?? kids;
    // Somebody on a do-not-release list may be the very person being added, under
    // a spelling the list would not catch. The parent ticks that child themselves.
    const ticked = options.length === 1 ? options.map((k) => k.id)
      : p?.kidIds ?? options.filter((k) => !k.restricted).map((k) => k.id);
    setForm({ first_name: p?.first ?? '', last_name: p?.last ?? '', email: p?.email ?? '', kidIds: ticked, options, openedAt: Date.now() });
  }

  async function send(who, kidIds, key) {
    if (busy) return;
    const first = who.first_name.trim();
    const last = who.last_name.trim();
    const email = who.email.trim();
    const bad = !first || !last ? 'Add their first and last name.'
      : !emailIsValid(email) ? EMAIL_LOOKS_WRONG
      : !kidIds.length ? 'Choose at least one child.' : null;
    if (bad) { setMsg({ at: key, error: bad }); return; }
    setMsg(null); setBusy(key);
    try {
      const { data: res, error } = await supabase.functions.invoke('family-access', {
        body: { action: 'invite', student_ids: kidIds, first_name: first, last_name: last, email },
      });
      if (error || !res?.ok) {
        const detail = await error?.context?.json?.().catch(() => null);
        setMsg({ at: key, error: detail?.error || SORRY });
      } else {
        setForm(null);
        setMsg({
          at: key,
          done: `We emailed ${first} at ${email}. They can sign in from that email to see ${namesOf(res.emailed)}.`,
        });
      }
    } catch {
      setMsg({ at: key, error: SORRY });
    } finally {
      await load();
      setBusy('');
    }
  }

  async function remove(person) {
    if (busy || !removing?.ids.length) return;
    setBusy(person.email); setMsg(null);
    const gone = [];
    let failed = false;
    for (const id of removing.ids) {
      const { error } = await supabase.rpc('remove_student_parent', { p_id: id });
      if (error) failed = true;
      else gone.push(person.rows.find((r) => r.id === id).student_id);
    }
    setMsg({
      at: person.email,
      done: gone.length ? `${person.first} no longer has access to ${namesOf(gone)}.` : '',
      error: failed ? SORRY : '',
    });
    setRemoving(null);
    await load();
    setBusy('');
  }

  const flip = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <div>
      <p className="text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Other parent&rsquo;s login</p>
      <p className="mt-1 text-sm text-j2s-ink/70">
        Give another parent their own login. They can see your child&rsquo;s classes, report an absence, change pickup,
        and register your child for more. They can&rsquo;t see your payments or your do-not-release list.
      </p>

      <div className="mt-4 space-y-3">
        {people.map((p) => {
          const mine = p.rows.filter((r) => kids.some((k) => k.id === r.student_id));
          const sees = (test) => namesOf(mine.filter(test).map((r) => r.student_id));
          const [has, invited, unsent] = [sees((r) => r.accepted_at), sees((r) => !r.accepted_at && r.sent_at), sees((r) => !r.accepted_at && !r.sent_at)];
          const pending = mine.filter((r) => !r.accepted_at);
          const rest = kids.filter((k) => !mine.some((r) => r.student_id === k.id));
          const open = removing?.email === p.email;
          return (
            <section key={p.email} className="rounded-2xl border border-j2s-purple/10 bg-white p-5 shadow-card">
              <p className="font-semibold text-j2s-ink">{`${p.first} ${p.last}`.trim()}</p>
              <p className="break-words text-sm text-j2s-ink/70">{p.email}</p>
              <div className="mt-1 text-sm text-j2s-ink/70">
                {has && <p>Has access to {has}</p>}
                {invited && <p>Invited for {invited}. They haven&rsquo;t signed in yet.</p>}
                {unsent && <p>Not emailed yet for {unsent}.</p>}
              </div>
              {open ? (
                <div className="mt-3">
                  <p className="text-sm text-j2s-ink">
                    {mine.length > 1 ? `Remove ${p.first}’s access to which children?` : `Remove ${p.first}’s access to ${namesOf([mine[0].student_id])}?`}
                    {' '}Classes they paid for stay booked.
                  </p>
                  {mine.length > 1 && mine.map((r) => (
                    <KidBox key={r.id} label={kids.find((k) => k.id === r.student_id).label} checked={removing.ids.includes(r.id)} disabled={!!busy}
                      onChange={() => setRemoving((x) => ({ ...x, ids: flip(x.ids, r.id) }))} />
                  ))}
                  <div className="mt-2 flex flex-wrap gap-3">
                    <button type="button" onClick={() => remove(p)} disabled={!!busy || !removing.ids.length}
                      className="min-h-[44px] rounded-xl bg-j2s-orange-dark px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                      {busy === p.email ? 'Removing…' : 'Remove access'}
                    </button>
                    <button type="button" onClick={() => setRemoving(null)} disabled={!!busy}
                      className="min-h-[44px] px-3 text-sm font-semibold text-j2s-ink/60">Not now</button>
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-x-5">
                  {pending.length > 0 && (
                    <button type="button" disabled={!!busy} className={LINK}
                      onClick={() => send({ first_name: p.first, last_name: p.last, email: p.email }, pending.map((r) => r.student_id), p.email)}>
                      {busy === p.email ? 'Sending…' : pending.some((r) => r.sent_at) ? 'Send it again' : 'Send it'}
                    </button>
                  )}
                  {rest.length > 0 && (
                    <button type="button" disabled={!!busy} className={LINK}
                      onClick={() => start({ first: p.first, last: p.last, email: p.email, options: rest })}>
                      Add {nameList(rest.map((k) => k.label))}
                    </button>
                  )}
                  <button type="button" disabled={!!busy}
                    onClick={() => { setMsg(null); setForm(null); setRemoving({ email: p.email, ids: mine.map((r) => r.id) }); }}
                    className="min-h-[44px] text-sm font-semibold text-j2s-ink/60 hover:text-j2s-orange-dark disabled:opacity-50">
                    Remove
                  </button>
                </div>
              )}
              {msg?.at === p.email && <Message msg={msg} />}
            </section>
          );
        })}

        {form ? (
          <form ref={bottom} className="grid scroll-mt-28 gap-4 rounded-2xl border border-j2s-purple/10 bg-white p-5 shadow-card sm:grid-cols-2"
            onSubmit={(e) => { e.preventDefault(); send(form, form.kidIds, 'new'); }}>
            {[['first_name', 'First name'], ['last_name', 'Last name'], ['email', 'Email']].map(([k, label]) => (
              <div key={k} className={k === 'email' ? 'sm:col-span-2' : ''}>
                <label className="label-field" htmlFor={`other-parent-${k}`}>{label}</label>
                {/* Not type=email: the browser's own bubble would replace our sentence. */}
                <input id={`other-parent-${k}`} className="input-field" inputMode={k === 'email' ? 'email' : undefined}
                  autoComplete="off" disabled={!!busy} value={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
              </div>
            ))}
            {(kids.length > 1 || form.options[0].restricted) && (
              <fieldset className="sm:col-span-2">
                <legend className="label-field">Which children can they see?</legend>
                {form.options.map((k) => (
                  <KidBox key={k.id} label={k.label} hint={k.restricted ? 'Has a do-not-release list. Check it first.' : ''} checked={form.kidIds.includes(k.id)} disabled={!!busy}
                    onChange={() => setForm((f) => ({ ...f, kidIds: flip(f.kidIds, k.id) }))} />
                ))}
              </fieldset>
            )}
            <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
              <button type="submit" disabled={!!busy}
                className="min-h-[44px] rounded-xl bg-j2s-purple px-5 py-2.5 font-semibold text-white hover:bg-j2s-purple/90 disabled:opacity-50">
                {busy === 'new' ? 'Sending…' : form.first_name.trim() ? `Email ${form.first_name.trim()} a login` : 'Email the login'}
              </button>
              <button type="button" disabled={!!busy} onClick={() => { setForm(null); setMsg(null); }} className="min-h-[44px] text-sm font-semibold text-j2s-ink/60">
                Not now
              </button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-3">
            {suggested.map((s) => (
              <button key={s.email} type="button" disabled={!!busy} onClick={() => start(s)} className={OUTLINE}>Give {s.first} a login</button>
            ))}
            <button type="button" disabled={!!busy} onClick={() => start()} className={OUTLINE}>Add another parent</button>
          </div>
        )}

        {msg && !people.some((p) => p.email === msg.at) && <Message msg={msg} />}
      </div>
    </div>
  );
}

function Message({ msg }) {
  return (
    <>
      {msg.error && <p role="alert" className="mt-2 text-sm font-semibold text-j2s-orange-dark">{msg.error}</p>}
      {msg.done && <p role="status" className="mt-2 text-sm font-semibold text-j2s-purple">{msg.done}</p>}
    </>
  );
}

function KidBox({ label, hint, checked, disabled, onChange }) {
  return (
    <label className="flex min-h-[44px] cursor-pointer items-center gap-3 text-j2s-ink">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} className="h-5 w-5 shrink-0 accent-j2s-purple" />
      <span>
        {label}
        {hint && <span className="block text-sm text-j2s-ink/70">{hint}</span>}
      </span>
    </label>
  );
}
