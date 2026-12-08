// A partner contact marked "No longer here" (partner_contacts.inactive_at) must
// get no roster and no partner email, and must not be able to sign in
// (2026-12-08). Every reader that picks recipients from partner_contacts
// directly, rather than through a portal login, has to filter on it. These
// tests fail if one of them stops.
import { assert } from "https://deno.land/std@0.168.0/testing/asserts.ts";

const read = (p: string) => Deno.readTextFileSync(new URL(p, import.meta.url));

// The partner_contacts query inside `text`, from the .from() call to its first
// statement end, so a filter on some OTHER query cannot satisfy the test.
function contactQuery(text: string): string {
  const at = text.search(/\.from\(\s*["']partner_contacts["']\s*\)/);
  assert(at >= 0, "partner_contacts query not found");
  const end = text.indexOf(";", at);
  return text.slice(at, end);
}

for (const fn of ["lifecycle-automations-cron", "email-program-roster", "email-camp-roster"]) {
  Deno.test(`${fn}: roster recipients skip contacts marked No longer here`, () => {
    const q = contactQuery(read(`../../${fn}/index.ts`));
    assert(/\.is\(\s*["']inactive_at["']\s*,\s*null\s*\)/.test(q), `${fn} must filter inactive_at`);
  });

  Deno.test(`${fn}: a failed recipients read stops instead of sending to fewer people`, () => {
    const text = read(`../../${fn}/index.ts`);
    const at = text.search(/\.from\(\s*["']partner_contacts["']\s*\)/);
    const after = text.slice(at, at + 900);
    assert(/error:\s*contactsErr/.test(text.slice(at - 200, at)), `${fn} must read the error`);
    assert(/if \(contactsErr\) throw/.test(after), `${fn} must throw on a failed read`);
  });
}

Deno.test("migration: marking a contact gone removes the login, and a gone contact cannot be given one", () => {
  const sql = read("../../../migrations/20261208b_partner_contact_no_longer_here.sql");
  assert(/new\.inactive_at is not null and old\.inactive_at is null/.test(sql), "revoke trigger must fire on inactive_at");
  assert(/after update of contact_email, partner_id, organization_id, inactive_at/.test(sql), "trigger must watch inactive_at");
  assert(/if v_gone then\s+raise exception/.test(sql), "grant guard must refuse a gone contact");
  const msg = sql.slice(sql.indexOf("function public.create_partner_message"));
  assert(/c\.inactive_at is null/.test(msg), "partner messages must skip gone contacts");
});
