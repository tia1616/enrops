// Pins the claim order for one person's digest over the per-login ledger.

import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { deliverToPerson, type Ledger } from "./personDelivery.ts";
import type { DigestRecipient, DigestRow } from "./digestEmail.ts";

const row = (access_id: string, provider_name: string): DigestRow => ({
  access_id, partner_id: "p", partner_name: "Sample City Parks", to_email: "r@x.org", week_of: "2026-12-07",
  provider_name, kind: "expiring", label: "Insurance certificate", item_date: "2026-12-28",
});
const person: DigestRecipient = {
  to: "r@x.org",
  logins: [
    { accessId: "a1", rows: [row("a1", "Bright Sparks")] },
    { accessId: "a2", rows: [row("a2", "Paintbox"), row("a2", "Paintbox")] },
    { accessId: "a3", rows: [row("a3", "Tumble Town")] },
  ],
};

/** An in-memory ledger: `taken` are rows an earlier run already holds; `failOn` throws on that login's claim. */
function fakeLedger(taken: string[] = [], failOn?: string) {
  const rows = new Map<string, number>(taken.map((a) => [a, 1]));
  const log: string[] = [];
  const ledger: Ledger = {
    claim: async (a) => {
      if (a === failOn) throw new Error("claim failed: boom");
      if (rows.has(a)) return null;
      rows.set(a, 0); log.push(`claim ${a}`); return a;
    },
    confirm: async (id, n) => { rows.set(id, n); log.push(`confirm ${id}`); },
    release: async (id) => { rows.delete(id); log.push(`release ${id}`); },
  };
  return { ledger, rows, log };
}

Deno.test("one email lists every login, then confirms each", async () => {
  const { ledger, log } = fakeLedger();
  const sent: DigestRow[][] = [];
  const r = await deliverToPerson(person, ledger, async (rows) => { sent.push(rows); return true; });
  assertEquals(sent.length, 1);
  assertEquals(sent[0].map((x) => x.provider_name), ["Bright Sparks", "Paintbox", "Paintbox", "Tumble Town"]);
  assertEquals(r.status, "sent");
  assertEquals(r.listed, 4);
  assertEquals(log, ["claim a1", "claim a2", "claim a3", "confirm a1", "confirm a2", "confirm a3"]);
});

Deno.test("a login an earlier run reported is left out, not repeated", async () => {
  const { ledger, rows } = fakeLedger(["a2"]);
  const sent: DigestRow[][] = [];
  const r = await deliverToPerson(person, ledger, async (x) => { sent.push(x); return true; });
  assertEquals(sent[0].map((x) => x.provider_name), ["Bright Sparks", "Tumble Town"]);
  assertEquals(r.listed, 2);
  assertEquals(rows.get("a2"), 1); // the earlier run's row is untouched
});

Deno.test("every login already reported: no email", async () => {
  const { ledger } = fakeLedger(["a1", "a2", "a3"]);
  let calls = 0;
  const r = await deliverToPerson(person, ledger, async () => { calls++; return true; });
  assertEquals(calls, 0);
  assertEquals(r.status, "already_claimed");
});

Deno.test("a failed send releases every claim for a re-run", async () => {
  const { ledger, rows, log } = fakeLedger();
  const r = await deliverToPerson(person, ledger, async () => false);
  assertEquals(r.status, "released");
  assertEquals(rows.size, 0);
  assertEquals(log.filter((l) => l.startsWith("release")), ["release a1", "release a2", "release a3"]);
});

Deno.test("a claim that fails part way gives back the ones already taken", async () => {
  const { ledger, rows } = fakeLedger([], "a3");
  let calls = 0;
  await assertRejects(() => deliverToPerson(person, ledger, async () => { calls++; return true; }), Error, "boom");
  assertEquals(calls, 0);
  assertEquals(rows.size, 0);
});
