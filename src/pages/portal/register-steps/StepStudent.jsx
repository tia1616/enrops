import React from 'react';
import { PickupDismissalSection, CustomQuestionsSection, hasPickupSection } from './RegExtraFields.jsx';
import { GRADE_OPTIONS_LONG, gradeFitProblem, ageFitProblem } from '../../../lib/grades.js';
import { programsForChild, childNeedsGrade } from '../../../lib/cartPrograms.js';
import { needsAftercareProvider } from '../../../lib/dismissal.js';
// The referral answers, incl. the tenant-derived "<provider> email" option, live
// in src/lib/referral.js so no tenant's channel can be written into this file
// again - see the note there and src/lib/referral.test.mjs.
import { referralOptions } from '../../../lib/referral.js';
// Catches a parent's own birth date in the child's field. Shared with
// Register.jsx's advance guard so the message and the block agree - see
// src/lib/studentBirthdate.js for why the band is loose.
import { birthdateProblem } from '../../../lib/studentBirthdate.js';
import { matchingSavedChild } from '../../../lib/savedFamily.js';

// Was a local list that stopped at 6th grade while operators could set a class to
// any grade, so a family whose child was in 7th could not pick a grade and could not
// register. Now the shared range, in parent wording. ADDITIVE - 7th through 12th are
// gained, nothing a family could already choose is taken away.
const GRADE_OPTIONS = GRADE_OPTIONS_LONG;

// savedChildren / onPickSaved / onStartNew / savedListsNote: the signed-in
// family's own children (src/lib/savedFamily.js). Picking one fills the form from
// their record and marks this cart child with its id, so create-registration
// reuses the record instead of making a second one. Empty for a new family.
export default function StepStudent({ student, onUpdate, childIndex, regFields = { std: {}, custom: [] }, child = {}, onUpdateChild = () => {}, lean = false, orgName = '', savedChildren = [], savedChildrenTaken = [], onPickSaved = () => {}, onStartNew = () => {}, savedListsNote = null }) {
  const { std = {}, custom = [] } = regFields;
  const pickedId = child.existing_student_id || null;
  // Typed a name that is already on their account? Offer the saved record rather
  // than quietly making a duplicate - but ask, never link silently.
  const typedMatch = !pickedId ? matchingSavedChild(student, savedChildren) : null;
  // ...or a child already picked for another child in this cart: say so, since
  // carrying on would register a second record for the same child.
  const takenMatch = !pickedId && !typedMatch ? matchingSavedChild(student, savedChildrenTaken) : null;
  const referrals = referralOptions(orgName);
  const dobProblem = birthdateProblem(student.birthdate);
  // EVERY class this child is actually buying, VIP bundle legs included.
  //
  // Read through programsForChild rather than `item.program`: a VIP bundle is ONE
  // item holding three term rows, and reading the item's own program would check
  // only the Fall leg. StepReview matches per line and so would have caught a
  // Winter-only mismatch this screen had said nothing about - the form and the last
  // screen before the card disagreeing about the same child. One join, one answer,
  // and it has tests in src/lib/cartPrograms.test.mjs because neither screen can be
  // imported by the test runner.
  //
  // Deduped by message: the three legs of a bundle share a grade range, so without
  // this a VIP family would get the same sentence three times under one dropdown,
  // which reads as a bug rather than as emphasis.
  //
  // This step renders ONE child at a time, so the message needs no name to be
  // unambiguous about who it is about.
  //
  // Same call the advance guard makes, with the same provider name, so the box
  // under the field and the sentence beside the refused Continue press are the
  // same string rather than two that can drift.
  const gradeWarnings = [...new Set(
    programsForChild(child)
      .map((program) => (gradeFitProblem(program, student.grade, orgName)
        || ageFitProblem(program, student.birthdate, orgName))?.message)
      .filter(Boolean),
  )];
  const asksGrade = childNeedsGrade(child);
  const warningBoxes = gradeWarnings.map((message, i) => (
    <div
      key={message}
      // Indexed, because more than one of these can render and a repeated
      // id is invalid HTML that resolves to the first match - the same
      // trap RegExtraFields already documents for its per-child inputs.
      id={`student-grade-problem-${childIndex}-${i}`}
      role="alert"
      className="mt-2 rounded-lg border-2 border-j2s-orange-dark/30 bg-j2s-orange-dark/5 px-4 py-3 text-sm text-j2s-orange-dark"
    >
      {message}
    </div>
  ));
  return (
    <div>
      <h1 className="font-titan text-3xl text-j2s-ink sm:text-4xl">
        {childIndex === 0 ? 'About your student' : `About child ${childIndex + 1}`}
      </h1>
      <p className="mt-2 text-j2s-ink/70">
        {/* Written to the PARENT. "Your roster" was the operator's word for it,
            addressed to the wrong person entirely. */}
        {lean
          ? 'We use this to save your child’s spot and keep their safety details on hand.'
          : 'We use this info for rosters, medical notes, and pickup.'}
      </p>

      {(savedChildren.length > 0 || pickedId) && (
        <div className="mt-6 rounded-2xl border-2 border-j2s-purple/15 bg-j2s-purple-soft/20 p-4">
          <p className="text-sm font-semibold text-j2s-ink">Who is this for?</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {savedChildren.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onPickSaved(c)}
                aria-pressed={pickedId === c.id}
                className={`rounded-full border-2 px-4 py-2 text-sm font-semibold transition ${
                  pickedId === c.id ? 'border-j2s-purple bg-j2s-purple text-white' : 'border-j2s-purple/30 bg-white text-j2s-ink hover:border-j2s-purple'
                }`}
              >
                {`${c.first_name || ''} ${c.last_name || ''}`.trim()}
              </button>
            ))}
            <button
              type="button"
              onClick={onStartNew}
              aria-pressed={!pickedId}
              className={`rounded-full border-2 px-4 py-2 text-sm font-semibold transition ${
                !pickedId ? 'border-j2s-purple bg-j2s-purple text-white' : 'border-j2s-purple/30 bg-white text-j2s-ink hover:border-j2s-purple'
              }`}
            >
              Someone new
            </button>
          </div>
          {pickedId && (
            <p className="mt-3 text-sm text-j2s-ink/70">
              We filled in what we have on file. Check it, and add this year's grade{std.homeroom_teacher ? ' and homeroom' : ''}.
              {' '}Clearing a box here doesn't remove what's on file; to remove something
              (an allergy your child has outgrown, say), use your family page.
            </p>
          )}
        </div>
      )}
      {typedMatch && (
        <div className="mt-4 rounded-lg border-2 border-j2s-purple/20 bg-white px-4 py-3 text-sm text-j2s-ink" role="status">
          {`${typedMatch.first_name} ${typedMatch.last_name}`.trim()} is already on your account.{' '}
          <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={() => onPickSaved(typedMatch)}>
            Use their saved details
          </button>
        </div>
      )}
      {takenMatch && (
        <div className="mt-4 rounded-lg border-2 border-j2s-orange-dark/30 bg-j2s-orange-dark/5 px-4 py-3 text-sm text-j2s-ink" role="status">
          {`${takenMatch.first_name} ${takenMatch.last_name}`.trim()} is already in your cart as another child.
          To add classes for them, go back to that child instead of entering them again.
        </div>
      )}

      {/* data-reg-field marks the field each advanceProblem() sentence is about,
          so the wizard's "Take me there" can find it without this component
          knowing the wizard exists. See src/lib/registerAdvance.js. */}
      <div className="mt-8 grid gap-5 sm:grid-cols-2">
        <div data-reg-field="student_first_name">
          <label className="label-field">First name *</label>
          <input
            className="input-field"
            value={student.first_name}
            onChange={(e) => onUpdate({ first_name: e.target.value })}
            autoComplete="off"
            name="student-first-name"
          />
        </div>
        <div data-reg-field="student_last_name">
          <label className="label-field">Last name *</label>
          <input
            className="input-field"
            value={student.last_name}
            onChange={(e) => onUpdate({ last_name: e.target.value })}
            autoComplete="off"
            name="student-last-name"
          />
        </div>
        {/* ASKED OF EVERY FAMILY, not just the legacy tenant's. Jessica, 2026-08-07:
            "lean org reg should ask for grades though." Providers can now state a
            grade range on a class, so a roster with no grade on it is a gap for
            exactly the operators who just gained the field.

            REQUIRED OF EVERY FAMILY as of 2026-09-04. It was optional for lean orgs
            for four weeks, on the reasoning that adding a new blocking field to a
            working payment path should not happen in the same pass that introduces
            the question. That pass is long over, and the measurement it was waiting
            for came back: of the 128 children the Ukulele Project took after the
            field went live, 3 came through with no grade, and the 8 from before it
            existed have none either. An optional field on a checkout is answered by
            most and skipped by some, and "some" is the roster gap the provider then
            has to chase by hand. Enforced in registerAdvance.js, which now applies
            the same rule to every org - founding-plan tenants included, since those
            are lean too.

            The asterisk follows the real rule rather than being decorative, so it
            is unconditional now that the rule is. */}
        {/* Not asked when every program in the cart is an age-based camp
            (cartPrograms childNeedsGrade): the birth date below answers it. */}
        {asksGrade && (
        <div data-reg-field="student_grade">
          {/* htmlFor/id because the label was naming nothing: a screen reader
              announced this only as "Select...". */}
          <label className="label-field" htmlFor={`student-grade-${childIndex}`}>
            Grade *
          </label>
          <select
            id={`student-grade-${childIndex}`}
            className="input-field"
            value={student.grade}
            onChange={(e) => onUpdate({ grade: e.target.value })}
            aria-invalid={gradeWarnings.length ? 'true' : undefined}
            // Every message, space-separated, not just the first. A VIP bundle
            // whose terms carry different ranges renders more than one box, and
            // aria-describedby naming a single id would read one of them out and
            // silently drop the rest.
            aria-describedby={gradeWarnings.length
              ? gradeWarnings.map((_, i) => `student-grade-problem-${childIndex}-${i}`).join(' ')
              : undefined}
          >
            <option value="">Select&hellip;</option>
            {GRADE_OPTIONS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </select>
          {/* THIS BLOCKS, so it wears the blocking colours. It was purple-soft
              while it was only a warning; Jessica made it a gate on 2026-09-03
              and the styling had to follow, because a box that stops a family
              must not look like the same box that does not. It is now the exact
              orange treatment the birth-date problem uses two fields below, which
              is the palette this form already uses for "you cannot go on".

              role="alert" and aria-invalid, both upgraded from the warning
              version for the same reason: the value now IS refused, and a screen
              reader that says otherwise would contradict the Continue button. */}
          {warningBoxes}
        </div>
        )}
        <div data-reg-field="student_birthdate">
          <label className="label-field" htmlFor={`student-birthdate-${childIndex}`}>Birth date *</label>
          <input
            id={`student-birthdate-${childIndex}`}
            type="date"
            className="input-field"
            value={student.birthdate}
            onChange={(e) => onUpdate({ birthdate: e.target.value })}
            required
            // The field a parent is most likely to fill with their OWN details,
            // so it stays out of the browser's identity autofill the same way
            // the name fields above do.
            autoComplete="off"
            name={`student-birthdate-${childIndex}`}
            aria-invalid={dobProblem ? 'true' : undefined}
            aria-describedby={dobProblem ? `student-birthdate-problem-${childIndex}` : undefined}
          />
          {/* Shown inline rather than only disabling Continue: a greyed-out
              button with no reason is the silent-wall pattern, and this is
              precisely the mistake nobody notices until the confirmation email
              greets the wrong person. */}
          {dobProblem && (
            <div
              id={`student-birthdate-problem-${childIndex}`}
              className="mt-2 rounded-lg border-2 border-j2s-orange-dark/30 bg-j2s-orange-dark/5 px-4 py-3 text-sm text-j2s-orange-dark"
              role="alert"
            >
              {dobProblem.message}
            </div>
          )}
          {/* With no grade question, the age mismatch shows here instead. */}
          {!asksGrade && warningBoxes}
        </div>
        {/* A NORMAL CONFIGURABLE QUESTION as of 2026-08-31, not a hardcoded one.
            This used to be `{!lean && ...}`, where `lean` is
            `instructor_pay_model !== 'legacy_own_platform'` - a BILLING column.
            Measured on prod 2026-08-28: j2s was the only active org of seven
            whose families were ever asked, and the providers who could not see
            it here could not see it in Registration Questions either, so one of
            them built a duplicate custom question. Now the provider decides,
            like the other standard questions, and j2s's row was seeded ON and
            REQUIRED in 20260831a so nothing changed for the families mid-season.

            Presence in `std` means enabled: get_active_registration_fields
            returns active rows only, which is the same test the dismissal,
            pickup and do-not-release questions below already use.

            Required as of 2026-08-24 for the org that asks it. Jessica, on FA26:
            42 of 118 confirmed registrations had no homeroom teacher, so
            instructors collecting a class from classrooms had nothing to go on
            for a third of the roster.

            The asterisk follows the REAL rule and is enforced in
            registerAdvance.js - the same pair as Grade above, though Grade's rule
            stopped varying on 2026-09-04 and its label is now unconditional.
            "(optional)" is spelled out rather than left blank because every
            sibling field here is starred, so an unmarked one reads as a mistake
            and a parent skips it - which is what the grade field's label said
            while it still had an optional half. */}
        {std.homeroom_teacher && (
          <div data-reg-field="student_homeroom">
            <label className="label-field" htmlFor={`student-homeroom-${childIndex}`}>
              {std.homeroom_teacher.label || 'Homeroom teacher'}
              {std.homeroom_teacher.required ? ' *' : ' (optional)'}
            </label>
            <input
              id={`student-homeroom-${childIndex}`}
              className="input-field"
              value={student.homeroom_teacher}
              onChange={(e) => onUpdate({ homeroom_teacher: e.target.value })}
              placeholder="e.g. Ms. Smith"
            />
          </div>
        )}
      </div>

      <h2 className="mt-10 font-titan text-xl text-j2s-ink">Health &amp; safety</h2>
      <div className="mt-4 grid gap-5">
        <div>
          <label className="label-field">Allergies</label>
          <textarea
            className="input-field min-h-[70px]"
            value={student.allergies}
            onChange={(e) => onUpdate({ allergies: e.target.value })}
            placeholder="Food, environmental, etc. Leave blank if none."
          />
        </div>
        <div>
          <label className="label-field">Medical notes or accommodations</label>
          <textarea
            className="input-field min-h-[70px]"
            value={student.medical_notes}
            onChange={(e) => onUpdate({ medical_notes: e.target.value })}
            placeholder="Anything our instructor should know. Leave blank if none."
          />
        </div>
      </div>

      <h2 className="mt-10 font-titan text-xl text-j2s-ink">Emergency contact</h2>
      <p className="mt-1 text-sm text-j2s-ink/60">
        Someone we can reach if we can't reach you.
      </p>
      {child.other_parents_child && (
        <p className="mt-1 text-sm text-j2s-ink/60">
          If an emergency contact or birth date is already on file, we keep it. To change it, please tell {orgName || 'us'}.
        </p>
      )}
      <div className="mt-4 grid gap-5 sm:grid-cols-2">
        <div data-reg-field="emergency_name">
          <label className="label-field">Name *</label>
          <input
            className="input-field"
            value={student.emergency_contact_name}
            onChange={(e) => onUpdate({ emergency_contact_name: e.target.value })}
          />
        </div>
        <div data-reg-field="emergency_phone">
          <label className="label-field">Phone *</label>
          <input
            type="tel"
            className="input-field"
            value={student.emergency_contact_phone}
            onChange={(e) => onUpdate({ emergency_contact_phone: e.target.value })}
          />
        </div>
      </div>

      {hasPickupSection(std) && (
        <>
          <h2 className="mt-10 font-titan text-xl text-j2s-ink">Pickup &amp; dismissal</h2>
          <p className="mt-1 text-sm text-j2s-ink/60">Who we can release your child to.</p>
          <PickupDismissalSection
            std={std}
            // One child renders at a time in this wizard, so nothing collides
            // today. Passed anyway so it stays correct if the step ever shows
            // siblings side by side.
            instanceKey={`child-${childIndex}`}
            dismissalMethod={student.dismissal_method || ''}
            // Clear the provider name when the answer moves off aftercare, so a
            // name typed and then reconsidered cannot ride along to the roster
            // attached to an answer it no longer describes.
            onDismissalChange={(v) => onUpdate(
              needsAftercareProvider(v)
                ? { dismissal_method: v }
                : { dismissal_method: v, aftercare_provider: '' },
            )}
            aftercareProvider={student.aftercare_provider || ''}
            onAftercareProviderChange={(v) => onUpdate({ aftercare_provider: v })}
            pickup={child.authorized_pickup || []}
            onPickupChange={(v) => onUpdateChild({ authorized_pickup: v })}
            doNotRelease={child.do_not_release || []}
            onDoNotReleaseChange={(v) => onUpdateChild({ do_not_release: v })}
            savedListsNote={pickedId ? savedListsNote : null}
            pickupOnFile={!!(pickedId && child.saved_pickup_on_file)}
            dnrOnFile={!!(pickedId && child.saved_dnr_on_file)}
          />
          {child.other_parents_child && (
            <p className="help-text mt-3">
              Is there someone we should not release this child to? Please tell {orgName || 'us'} directly.
            </p>
          )}
        </>
      )}

      {custom.length > 0 && (
        <>
          <h2 className="mt-10 font-titan text-xl text-j2s-ink">A few more questions</h2>
          <CustomQuestionsSection
            fields={custom}
            answers={child.custom_answers || {}}
            onAnswer={(key, val) => onUpdateChild({ custom_answers: { ...(child.custom_answers || {}), [key]: val } })}
          />
        </>
      )}

      {!lean && (
        <>
          <h2 className="mt-10 font-titan text-xl text-j2s-ink">One last thing</h2>
          <div className="mt-4">
            <label className="label-field">How did you hear about us?</label>
            <select
              className="input-field"
              value={student.how_heard}
              onChange={(e) => onUpdate({ how_heard: e.target.value })}
            >
              <option value="">Select&hellip;</option>
              {referrals.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            {student.how_heard === 'Other' && (
              <input
                className="input-field mt-3"
                placeholder="Please tell us how&hellip;"
                value={student.how_heard_other}
                onChange={(e) => onUpdate({ how_heard_other: e.target.value })}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
