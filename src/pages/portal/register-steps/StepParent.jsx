import React from 'react';
import { GuardianSecondarySection } from './RegExtraFields.jsx';

// checkoutEmail: the email from the first step - the signed-in family's
// (`confirmed`: they typed our code, or were already signed in), or the one a
// guest typed. It IS this registration's email, so it is shown, not edited here;
// "Use a different email" goes back to the first step (signing out first when
// signed in).
export default function StepParent({ parent, onUpdate, guardianConfig, checkoutEmail = '', confirmed = false, offerLogin = false, onChangeEmail = () => {} }) {
  return (
    <div>
      <h1 className="font-titan text-3xl text-j2s-ink sm:text-4xl">
        Your contact info
      </h1>
      <p className="mt-2 text-j2s-ink/70">
        This is where your receipt and class updates will go.
      </p>

      <div className="mt-8 grid gap-5 sm:grid-cols-2">
        {/* data-reg-field: see src/lib/registerAdvance.js - it lets the wizard's
            "Take me there" land on the field its sentence is about. */}
        <div data-reg-field="parent_first_name">
          <label className="label-field">First name *</label>
          <input
            className="input-field"
            value={parent.first_name}
            onChange={(e) => onUpdate({ first_name: e.target.value })}
            autoComplete="given-name"
          />
        </div>
        <div data-reg-field="parent_last_name">
          <label className="label-field">Last name *</label>
          <input
            className="input-field"
            value={parent.last_name}
            onChange={(e) => onUpdate({ last_name: e.target.value })}
            autoComplete="family-name"
          />
        </div>
        <div data-reg-field="parent_email">
          <label className="label-field">Email</label>
          <p className="input-field bg-j2s-purple-soft/20 text-j2s-ink" aria-label="Your email">
            {checkoutEmail || parent.email}
          </p>
          <p className="help-text">
            {confirmed ? 'Confirmed. ' : ''}We'll send your receipt and updates here.{' '}
            <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={onChangeEmail}>
              Use a different email
            </button>
          </p>
        </div>
        <div data-reg-field="parent_phone">
          <label className="label-field">Phone *</label>
          <input
            type="tel"
            className="input-field"
            value={parent.phone}
            onChange={(e) => onUpdate({ phone: e.target.value })}
            autoComplete="tel"
          />
        </div>
        <div className="sm:col-span-2">
          <label className="label-field">Mailing address</label>
          <input
            className="input-field"
            value={parent.address}
            onChange={(e) => onUpdate({ address: e.target.value })}
            placeholder="Street, city, zip"
            autoComplete="street-address"
          />
          <p className="help-text">Optional.</p>
        </div>
      </div>

      <GuardianSecondarySection
        config={guardianConfig}
        value={parent.guardian2}
        onChange={(v) => onUpdate({ guardian2: v })}
        loginOffer={offerLogin ? 'ask' : confirmed ? null : 'later'}
        loginNeedsSignIn={!confirmed}
        // Signed in only: a guest's child is always a new record (the guardian
        // typed here is saved) and a guest has no family page to point at.
        checkoutNote={confirmed ? 'If a child already has a second guardian on file, change it on your family page.' : null}
      />
    </div>
  );
}
