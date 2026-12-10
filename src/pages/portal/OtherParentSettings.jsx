// "Other parent's login" in Settings: one card per child this parent registered.
// A child somebody else shared with them is not theirs to share on.
import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase.js';
import { pickupChildren } from '../../lib/parentHome.js';
import OtherParentLogin from './OtherParentLogin.jsx';

export default function OtherParentSettings({ parentId, enrollments }) {
  const [own, setOwn] = useState(null); // [{ id, guardian }]
  const kids = pickupChildren(enrollments);
  const idKey = kids.map((k) => k.id).join(',');

  useEffect(() => {
    let cancelled = false;
    if (!parentId || !idKey) return undefined;
    (async () => {
      const ids = idKey.split(',');
      const [st, con] = await Promise.all([
        supabase.from('students').select('id').eq('parent_id', parentId).in('id', ids),
        supabase.from('student_contacts').select('student_id, first_name, last_name, email')
          .in('student_id', ids).eq('role', 'guardian').order('sort_order'),
      ]);
      if (st.error) { console.warn('[other parent] could not load children:', st.error.message); return; }
      // The guardian only pre-fills the form, so a failed read costs nothing else.
      if (!cancelled) {
        setOwn((st.data || []).map((s) => ({ id: s.id, guardian: (con.data || []).find((c) => c.student_id === s.id) })));
      }
    })();
    return () => { cancelled = true; };
  }, [parentId, idKey]);

  const mine = kids.map((k) => ({ ...k, own: own?.find((o) => o.id === k.id) })).filter((k) => k.own);
  if (!mine.length) return null;
  return (
    <div>
      <p className="text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Other parent&rsquo;s login</p>
      <p className="mt-1 text-sm text-j2s-ink/70">
        Give another parent their own login. They can see your child&rsquo;s classes, report an absence, change pickup,
        and register your child for more. They can&rsquo;t see your payments or your do-not-release list.
      </p>
      <div className="mt-4 space-y-3">
        {mine.map((k) => (
          <OtherParentLogin key={k.id} studentId={k.id} childFirst={k.student.first_name} className={k.className} guardian={k.own.guardian} />
        ))}
      </div>
    </div>
  );
}
