// One person's digest over the per-login ledger, pure so the claim order is
// tested without a database. The ledger stays one row per login per Monday:
// each login is claimed, only claimed logins go in the email, and one send
// then confirms every claim or releases every claim for a re-run that day.

import { deliver, type DeliverResult } from "../_shared/claimThenSend.ts";
import { rowsOf, type DigestRecipient, type DigestRow } from "./digestEmail.ts";

export type Login = DigestRecipient["logins"][number];

export interface Ledger {
  /** Insert the login's row for that Monday; its id, or null if already there. Throws on error. */
  claim: (accessId: string, weekOf: string) => Promise<string | null>;
  confirm: (id: string, sent: number) => Promise<void>;
  release: (id: string) => Promise<void>;
}

export async function deliverToPerson(
  person: DigestRecipient,
  ledger: Ledger,
  sendRows: (rows: DigestRow[]) => Promise<boolean>,
): Promise<DeliverResult & { listed: number }> {
  const claimed = new Map<string, string>(); // access_id -> ledger row id
  let listed = 0;
  const releaseAll = async (logins: Login[]) => {
    for (const l of logins) {
      const id = claimed.get(l.accessId);
      if (id) await ledger.release(id);
    }
  };
  const result = await deliver<Login>(person.logins, {
    claim: async (all) => {
      const mine: Login[] = [];
      try {
        for (const l of all) {
          const id = await ledger.claim(l.accessId, l.rows[0].week_of);
          if (id) { claimed.set(l.accessId, id); mine.push(l); }
        }
      } catch (e) {
        // A claim failed part way: give back the ones already taken, or those
        // logins would sit claimed and unsent until next Monday.
        await releaseAll(mine);
        throw e;
      }
      return mine;
    },
    send: async (mine) => {
      const rows = rowsOf(mine);
      listed = rows.length;
      return (await sendRows(rows)) ? 1 : 0;
    },
    confirm: async (mine, sent) => {
      for (const l of mine) await ledger.confirm(claimed.get(l.accessId)!, sent);
    },
    release: releaseAll,
  });
  return { ...result, listed };
}
