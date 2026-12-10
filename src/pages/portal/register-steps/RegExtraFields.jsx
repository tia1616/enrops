// Customizable-registration (Chunk 2) — the new standard + custom question
// fields, as presentational components. Rendered inside the existing wizard
// steps (StepStudent / StepParent), and reusable later by the Settings builder
// preview so it's true WYSIWYG (one source of truth for how a question looks).
//
// Styling matches the existing register steps (label-field / input-field /
// help-text + j2s colors). Every field renders ONLY when the org has enabled
// the matching standard/custom question, so J2S's live form is unchanged until
// those are turned on in Settings.
import React from 'react';
import { offeredChoices, needsAuthorizedPickup, needsAftercareProvider } from '../../../lib/dismissal.js';
// The lock marker lives with the save rule it protects, not here - a locked row
// is only meaningful because doNotReleaseToSave carries it through verbatim.
import { isLockedContact } from '../../../lib/studentCare.js';
// parseRegFields moved to src/lib/registrationFields.js so the rule it applies
// is reachable by the test runner, which cannot import a .jsx. Re-exported here
// because several screens already import it from this module.
export { parseRegFields } from '../../../lib/registrationFields.js';

const MAX_PICKUP = 4;

// MOVED to src/lib/studentCare.js on 2026-08-31, and re-exported here so no
// import site changed. They are pure functions about contacts, and while they
// lived in this .jsx the plain-node test runner could not reach them - so the
// three screens that need the conflict rule each spelled out their own sentence
// for it, in two different wordings. careProblem() now owns it, once.
//
// IMPORTED as well as re-exported, because this file still CALLS
// pickupDnrConflicts for its own inline warning. A bare `export ... from` does
// not bind the name locally, so the re-export alone left a ReferenceError on the
// live registration form - which the build did not mind and
// freeIdentifiers.test.mjs did.
export { normalizeContactName } from '../../../lib/studentCare.js';
import { pickupDnrConflicts } from '../../../lib/studentCare.js';
export { pickupDnrConflicts };

// Is the "extra questions" content non-empty for a child? (drives whether we
// render the section header at all)
export function hasPickupSection(std) {
  return !!(std.dismissal_method || std.authorized_pickup || std.do_not_release);
}

function Req({ on }) {
  return on ? <span className="text-j2s-orange-dark"> *</span> : null;
}

// ── Pickup & dismissal ──────────────────────────────────────────────────────
// dismissal_method choice + (conditionally) the authorized-pickup list +
// (optionally) the do-not-release list. All three are separate standard
// questions; we render whichever are enabled.
// instanceKey MUST be unique per child whenever more than one of these is on the
// page at once, which the parent-portal pickup gate does - it renders one section
// per child in a single document. Two consequences of a shared identifier there:
// every child's radios join ONE native group, so answering for the second child
// unchecks the first in the DOM; and a duplicated input id makes the follow-up
// label resolve to the FIRST match, so tapping "Which aftercare program?" under
// child two focuses child one's box. Defaulted rather than required because the
// registration wizard renders a single child at a time and has no id to give.
// `lockSavedDoNotRelease` — a parent may ADD a do-not-release name but not
// remove or reword one that is already saved. Jessica, 2026-08-31. Adding to
// that list is always safe; removing a name may be exactly what a custody order
// forbids, and student_contacts has no `created_by`, so nothing can tell whether
// this parent, the other parent or the operator put it there. The operator keeps
// full edit on the roster, so the action still exists with them in the loop.
//
// OFF for the registration wizard and for operators: at checkout no row is saved
// yet, and an operator is exactly who is meant to be able to remove one. The
// flag names what it does to SAVED rows rather than naming a role, so a fourth
// caller cannot get the rule by accident.
//
// `savedListsNote` + `pickupOnFile` / `dnrOnFile` — checkout only, for a child the
// signed-in family picked from their saved children. A list that already has
// people on file is SHOWN, not edited: it is edited as a whole on the family page
// (StudentCare), and create-registration leaves that role untouched, so inputs
// would collect names that go nowhere. A list with nobody on file stays an
// ordinary input. Decided per list, so a business that requires a pickup person
// can still be answered for a child whose record only holds a guardian. The note
// (a sentence linking to that page) is rendered under each list shown on file.
export function PickupDismissalSection({ std, dismissalMethod, onDismissalChange, aftercareProvider, onAftercareProviderChange, pickup, onPickupChange, doNotRelease, onDoNotReleaseChange, instanceKey = 'single', lockSavedDoNotRelease = false, savedListsNote = null, pickupOnFile = false, dnrOnFile = false }) {
  const pickupShownOnFile = !!savedListsNote && pickupOnFile;
  const dnrShownOnFile = !!savedListsNote && dnrOnFile;
  const providerInputId = `aftercare-provider-${instanceKey}`;
  // From the shared module, not a hardcoded pair. Which answers this provider
  // offers comes from their own config. A provider who stored an explicit list
  // gets exactly that list and nothing else, so switching a new answer into the
  // default cannot change a form that is already taking registrations. Only a
  // provider who has never chosen - no row, or the options = NULL row that lean
  // onboarding writes - renders DEFAULT_OFFERED, which since 2026-09-02 includes
  // aftercare.
  const dismissalChoices = offeredChoices(std.dismissal_method?.options);
  const releasedToAdult = needsAuthorizedPickup(dismissalMethod);
  const showAftercareProvider = needsAftercareProvider(dismissalMethod);
  const list = Array.isArray(pickup) ? pickup : [];
  const dnr = Array.isArray(doNotRelease) ? doNotRelease : [];
  const conflicts = pickupDnrConflicts(list, dnr);

  function setPickupAt(i, patch) {
    // Use the same fallback base the render uses, so typing in the first
    // (placeholder) row when the list is still empty actually persists.
    const base = list.length ? list : [{ first_name: '', last_name: '', phone: '' }];
    const next = base.map((row, idx) => (idx === i ? { ...row, ...patch } : row));
    onPickupChange(next);
  }
  function addPickup() {
    if (list.length >= MAX_PICKUP) return;
    onPickupChange([...list, { first_name: '', last_name: '', phone: '' }]);
  }
  function removePickup(i) {
    onPickupChange(list.filter((_, idx) => idx !== i));
  }
  // A saved row is locked only when the caller asked for it. Enforced in the
  // HANDLERS, not merely by not drawing the controls: hiding a Remove button
  // still leaves the name editable, and `doNotReleaseToSave` carries whatever is
  // in state - so a reworded locked row would be saved as the new wording, which
  // is deletion with extra steps.
  const isLocked = (row) => lockSavedDoNotRelease && isLockedContact(row);
  const lockedCount = dnr.filter(isLocked).length;

  function setDnrAt(i, patch) {
    if (isLocked(dnr[i])) return;
    onDoNotReleaseChange(dnr.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));
  }
  function addDnr() {
    onDoNotReleaseChange([...dnr, { first_name: '', last_name: '' }]);
  }
  function removeDnr(i) {
    if (isLocked(dnr[i])) return;
    onDoNotReleaseChange(dnr.filter((_, idx) => idx !== i));
  }

  return (
    <div className="mt-4 grid gap-5">
      {std.dismissal_method && (
        <div data-reg-field="dismissal_method">
          <label className="label-field">
            {std.dismissal_method.label || 'How does your child leave?'}<Req on={std.dismissal_method.required} />
          </label>
          <div className="mt-2 grid gap-2">
            {dismissalChoices.map((opt) => (
              <label
                key={opt.value}
                className={`flex cursor-pointer items-center gap-3 rounded-lg border-2 px-4 py-3 transition ${
                  dismissalMethod === opt.value ? 'border-j2s-purple bg-j2s-purple-soft' : 'border-j2s-purple/15 hover:border-j2s-purple/40'
                }`}
              >
                <input
                  type="radio"
                  name={`dismissal_method-${instanceKey}`}
                  className="accent-j2s-purple"
                  checked={dismissalMethod === opt.value}
                  onChange={() => onDismissalChange(opt.value)}
                />
                <span className="text-sm text-j2s-ink">{opt.parent}</span>
              </label>
            ))}
          </div>
          {/* WHO the child goes to. Free text, Jessica's call: Jeff has one
              provider per site and nobody has used the field yet, so a preset
              list would be scaffolding for data that does not exist.

              The name is the entire point of this answer - "Aftercare" alone
              tells an instructor nothing about where the child is supposed to
              be. dismissalSummary() says so out loud on every staff surface
              when it is missing, rather than letting silence read as "we know". */}
          {showAftercareProvider && (
            <div className="mt-3" data-reg-field="aftercare_provider">
              {/* REQUIRED, matching the question it belongs to. dismissal_method is
                  always-required, so leaving its follow-up optional meant a family
                  could answer "aftercare" and leave the destination blank - the
                  roster would then read "Aftercare (provider not stated)" forever
                  for a family who did answer. Enforced by advanceProblem()
                  (src/lib/registerAdvance.js) and the pickup gate's blocker
                  through the same shared helper. */}
              <label className="label-field" htmlFor={providerInputId}>
                Which aftercare program?<span className="text-j2s-orange-dark"> *</span>
              </label>
              <input
                id={providerInputId}
                className="input-field"
                type="text"
                required
                maxLength={120}
                value={aftercareProvider || ''}
                onChange={(e) => onAftercareProviderChange?.(e.target.value)}
                placeholder="e.g. Champions"
              />
              <p className="help-text">So we know where to send your child at the end of class.</p>
            </div>
          )}
        </div>
      )}

      {std.authorized_pickup && (releasedToAdult || !std.dismissal_method) && (
        <div data-reg-field="authorized_pickup">
          <label className="label-field">
            {std.authorized_pickup.label || 'Besides the parent(s) listed in registration, who else is allowed to pick up your child?'}<Req on={std.authorized_pickup.required} />
          </label>
          {pickupShownOnFile ? (
            <SavedPeople rows={list} emptyText="Nobody else is on file." note={savedListsNote} />
          ) : (<>
          <p className="help-text">You don't need to list yourself. Add up to {MAX_PICKUP} other people we're allowed to release your child to.</p>
          <div className="mt-2 grid gap-3">
            {(list.length ? list : [{ first_name: '', last_name: '', phone: '' }]).map((row, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
                <input className="input-field" placeholder="First name" value={row.first_name || ''}
                  onChange={(e) => setPickupAt(i, { first_name: e.target.value })} />
                <input className="input-field" placeholder="Last name" value={row.last_name || ''}
                  onChange={(e) => setPickupAt(i, { last_name: e.target.value })} />
                <input className="input-field" type="tel" placeholder="Phone (optional)" value={row.phone || ''}
                  onChange={(e) => setPickupAt(i, { phone: e.target.value })} />
                {list.length > 1 ? (
                  <button type="button" onClick={() => removePickup(i)}
                    className="rounded-lg px-3 text-sm font-semibold text-j2s-ink/50 hover:text-j2s-orange-dark" aria-label="Remove person">Remove</button>
                ) : <span />}
              </div>
            ))}
          </div>
          {list.length < MAX_PICKUP && (
            <button type="button" onClick={addPickup} className="mt-2 text-sm font-semibold text-j2s-purple hover:underline">
              + Add another person
            </button>
          )}
          </>)}
        </div>
      )}

      {std.do_not_release && (
        <div data-reg-field="do_not_release">
          <label className="label-field">
            {std.do_not_release.label || 'Anyone we should NOT release your child to?'}<Req on={std.do_not_release.required} />
          </label>
          {dnrShownOnFile ? (
            <SavedPeople rows={dnr} emptyText="Nobody is on file." note={savedListsNote} />
          ) : (<>
          <p className="help-text">{std.do_not_release.required ? 'Required.' : 'Optional.'} Shared with our staff and your child's instructors for safe dismissal, never with other families.</p>
          {conflicts.length > 0 && (
            <div className="mt-2 rounded-lg border-2 border-j2s-orange-dark/30 bg-j2s-orange-dark/5 px-4 py-3 text-sm text-j2s-orange-dark" role="alert">
              <span className="font-semibold">{conflicts.join(', ')}</span>{' '}
              {conflicts.length > 1 ? 'are' : 'is'} on the approved pickup list above. The same person can't be on both lists — remove {conflicts.length > 1 ? 'them' : 'that name'} from one.
            </div>
          )}
          <div className="mt-2 grid gap-3">
            {dnr.map((row, i) => (
              isLocked(row) ? (
                /* Shown as a fact, not as a disabled input. A greyed-out text box
                   with a dead Remove beside it reads as a broken form; a plain
                   line reads as a record, which is what it is. The reason and the
                   route to change it are stated once below, not repeated per row. */
                <div key={i} className="flex items-center gap-2 rounded-lg border-2 border-j2s-purple/10 bg-j2s-purple-soft/20 px-4 py-3">
                  <span className="text-sm font-semibold text-j2s-ink">
                    {`${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Name on file'}
                  </span>
                  <span className="ml-auto text-xs text-j2s-ink/50">On file</span>
                </div>
              ) : (
                <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <input className="input-field" placeholder="First name" value={row.first_name || ''}
                    onChange={(e) => setDnrAt(i, { first_name: e.target.value })} />
                  <input className="input-field" placeholder="Last name" value={row.last_name || ''}
                    onChange={(e) => setDnrAt(i, { last_name: e.target.value })} />
                  <button type="button" onClick={() => removeDnr(i)}
                    className="rounded-lg px-3 text-sm font-semibold text-j2s-ink/50 hover:text-j2s-orange-dark" aria-label="Remove person">Remove</button>
                </div>
              )
            ))}
          </div>
          {/* Said ONCE, and only when there is something on file it applies to -
              a standing sentence on an empty list would describe nothing. It
              names the action rather than withholding it: the name CAN come off,
              it just goes through the provider, who is the only party that can
              see who put it there. */}
          {lockedCount > 0 && (
            <p className="help-text mt-2">
              {lockedCount === 1 ? 'This name is' : 'These names are'} already on file.
              You can add another below. To take {lockedCount === 1 ? 'one' : 'any of them'} off,
              contact us and we&rsquo;ll do it with you.
            </p>
          )}
          <button type="button" onClick={addDnr} className="mt-2 text-sm font-semibold text-j2s-purple hover:underline">
            + Add a name
          </button>
          </>)}
        </div>
      )}
    </div>
  );
}

// A saved list, shown as a record rather than as a form - the same "On file" line
// the locked do-not-release rows above use.
function SavedPeople({ rows, emptyText, note }) {
  const named = (rows || []).filter((r) => `${r?.first_name || ''}${r?.last_name || ''}`.trim());
  return (
    <div className="mt-2 grid gap-2">
      {named.length ? named.map((row, i) => (
        <div key={i} className="flex items-center gap-2 rounded-lg border-2 border-j2s-purple/10 bg-j2s-purple-soft/20 px-4 py-3">
          <span className="text-sm font-semibold text-j2s-ink">{`${row.first_name || ''} ${row.last_name || ''}`.trim()}</span>
          <span className="ml-auto text-xs text-j2s-ink/50">On file</span>
        </div>
      )) : <p className="text-sm text-j2s-ink/70">{emptyText}</p>}
      <p className="help-text">{note}</p>
    </div>
  );
}

// ── Second guardian ─────────────────────────────────────────────────────────
// `loginOffer` (checkout only): 'ask' shows "Give them their own login?", 'later'
// points a family who skipped the code at their family page, null shows neither.
// `loginNeedsSignIn`: a guest's Yes is confirmed on the dashboard (PendingParentLogin).
export function GuardianSecondarySection({ config, value, onChange, checkoutNote = null, loginOffer = null, loginNeedsSignIn = false }) {
  if (!config) return null;
  const g = value || {};
  const set = (patch) => onChange({ ...g, ...patch });
  return (
    <div data-reg-field="guardian_secondary">
      <h2 className="mt-10 font-titan text-xl text-j2s-ink">
        {config.label || 'Second parent or guardian'}
        {!config.required && <span className="ml-2 text-sm font-normal text-j2s-ink/50">(optional)</span>}
      </h2>
      <p className="mt-1 text-sm text-j2s-ink/60">Another adult for your child. Add their email and they&rsquo;ll get class emails too, like start dates and no-school days.</p>
      {/* Checkout only (the family page uses this section too, where the
          sentence would point at itself): create-registration adds this person
          only to a child with no second guardian on file yet, so a returning
          family must not believe a new one replaced the old one. */}
      {checkoutNote && <p className="mt-1 text-sm text-j2s-ink/60">{checkoutNote}</p>}
      <div className="mt-4 grid gap-5 sm:grid-cols-2">
        <div>
          <label className="label-field">First name<Req on={config.required} /></label>
          <input className="input-field" value={g.first_name || ''} onChange={(e) => set({ first_name: e.target.value })} />
        </div>
        <div>
          <label className="label-field">Last name<Req on={config.required} /></label>
          <input className="input-field" value={g.last_name || ''} onChange={(e) => set({ last_name: e.target.value })} />
        </div>
        <div>
          <label className="label-field">Email</label>
          <input type="email" className="input-field" value={g.email || ''} onChange={(e) => set({ email: e.target.value.trim() })} />
        </div>
        <div>
          <label className="label-field">Phone</label>
          <input type="tel" className="input-field" value={g.phone || ''} onChange={(e) => set({ phone: e.target.value })} />
        </div>
      </div>
      {loginOffer === 'ask' && (g.email || '').trim() && (
        <fieldset className="mt-5 rounded-xl border-2 border-j2s-purple/15 p-4">
          <legend className="px-1 text-sm font-semibold text-j2s-ink">Give them their own login? *</legend>
          <p className="text-sm text-j2s-ink/70">
            They can see classes, change who picks up your child, and register them for more. They can't see your payments.
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            {[[true, 'Yes'], [false, 'No']].map(([v, label]) => (
              <label
                key={label}
                className={`flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg border-2 px-5 py-2 transition ${
                  g.give_login === v ? 'border-j2s-purple bg-j2s-purple-soft' : 'border-j2s-purple/15 hover:border-j2s-purple/40'
                }`}
              >
                <input
                  type="radio"
                  name="guardian2-give-login"
                  className="accent-j2s-purple"
                  checked={g.give_login === v}
                  onChange={() => set({ give_login: v })}
                />
                <span className="text-sm text-j2s-ink">{label}</span>
              </label>
            ))}
          </div>
          {g.give_login === true && (
            <p className="help-text">
              {loginNeedsSignIn
                ? "After you register, sign in to your family page and we'll ask you to confirm. Then we'll email them."
                : "We'll email them a sign-in link once your registration is complete."}
            </p>
          )}
        </fieldset>
      )}
      {loginOffer === 'later' && (g.email || '').trim() && (
        <p className="help-text mt-3">Want to give them their own login? After you register, sign in and open your child's page.</p>
      )}
    </div>
  );
}

// ── Custom questions ────────────────────────────────────────────────────────
export function CustomQuestionsSection({ fields, answers, onAnswer }) {
  if (!fields || fields.length === 0) return null;
  const a = answers || {};
  return (
    <div className="mt-4 grid gap-5">
      {fields.map((f) => (
        <CustomQuestion key={f.id} field={f} value={a[f.field_key]} onChange={(v) => onAnswer(f.field_key, v)} />
      ))}
    </div>
  );
}

function CustomQuestion({ field, value, onChange }) {
  const label = (
    <label className="label-field">{field.label}<Req on={field.is_required} /></label>
  );
  const opts = Array.isArray(field.options) ? field.options : [];
  return (
    <div data-reg-field={`custom:${field.field_key}`}>
      {field.field_type !== 'checkbox' && label}
      {field.field_type === 'text' && (
        <input className="input-field" value={value || ''} onChange={(e) => onChange(e.target.value)} />
      )}
      {field.field_type === 'textarea' && (
        <textarea className="input-field min-h-[70px]" value={value || ''} onChange={(e) => onChange(e.target.value)} />
      )}
      {field.field_type === 'number' && (
        <input type="number" className="input-field" value={value ?? ''} onChange={(e) => onChange(e.target.value)} />
      )}
      {field.field_type === 'date' && (
        <input type="date" className="input-field" value={value || ''} onChange={(e) => onChange(e.target.value)} />
      )}
      {field.field_type === 'select' && (
        <select className="input-field" value={value || ''} onChange={(e) => onChange(e.target.value)}>
          <option value="">Select&hellip;</option>
          {opts.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      )}
      {field.field_type === 'multiselect' && (
        <div className="mt-1 grid gap-2">
          {opts.map((o) => {
            const arr = Array.isArray(value) ? value : [];
            const on = arr.includes(o);
            return (
              <label key={o} className="flex cursor-pointer items-center gap-2 text-sm text-j2s-ink">
                <input type="checkbox" className="accent-j2s-purple" checked={on}
                  onChange={() => onChange(on ? arr.filter((x) => x !== o) : [...arr, o])} />
                {o}
              </label>
            );
          })}
        </div>
      )}
      {field.field_type === 'checkbox' && (
        <label className="flex cursor-pointer items-center gap-2 text-sm text-j2s-ink">
          <input type="checkbox" className="accent-j2s-purple" checked={value === true || value === 'true'}
            onChange={(e) => onChange(e.target.checked)} />
          {field.label}{field.is_required ? <Req on /> : null}
        </label>
      )}
      {field.help_text && field.field_type !== 'checkbox' && <p className="help-text">{field.help_text}</p>}
    </div>
  );
}
