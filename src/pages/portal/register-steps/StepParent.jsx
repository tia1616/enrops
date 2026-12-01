import React from 'react';
import { GuardianSecondarySection } from './RegExtraFields.jsx';

// signedInEmail: the email the family confirmed with a code on the first step.
// It IS their email for this registration - create-registration uses the
// session's email, never a typed one - so it is shown, not editable. Registering
// with a different address means signing out and confirming that one.
export default function StepParent({ parent, onUpdate, guardianConfig, signedInEmail = '', onSignOut = () => {} }) {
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
          <p className="input-field bg-j2s-purple-soft/20 text-j2s-ink" aria-label="Your confirmed email">
            {signedInEmail || parent.email}
          </p>
          <p className="help-text">
            Confirmed. We'll send your receipt and updates here.{' '}
            <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={onSignOut}>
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
        checkoutNote="If a child already has a second guardian on file, change it on your family page."
      />
    </div>
  );
}
