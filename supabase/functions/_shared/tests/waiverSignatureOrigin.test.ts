// A waiver signature records the IP address and browser it came from
// (2026-12-09), so it holds up in a card dispute. Two writers: checkout fills
// both from its request, and the parent portal's direct insert is filled by a
// database trigger (20261209a).
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { clientIp, userAgent } from "../instructor.ts";

const fn = Deno.readTextFileSync(new URL("../../create-registration/index.ts", import.meta.url));

Deno.test("checkout: every signature row carries the request's IP and browser", () => {
  const at = fn.indexOf("sigsToInsert.push({");
  assert(at >= 0, "signature insert not found");
  const row = fn.slice(at, fn.indexOf("});", at));
  assert(/ip_address:\s*signedFromIp\b/.test(row));
  assert(/user_agent:\s*signedFromBrowser\b/.test(row));
  assert(/const signedFromIp = clientIp\(req\)/.test(fn));
  assert(/const signedFromBrowser = userAgent\(req\)/.test(fn));
});

Deno.test("a request with neither header gives null, never an error", () => {
  const req = new Request("https://x.test/");
  assertEquals(clientIp(req), null);
  assertEquals(userAgent(req), null);
});

Deno.test("migration: the trigger overrides what a browser sends and cannot block a signature", () => {
  const sql = Deno.readTextFileSync(
    new URL("../../../migrations/20261209a_waiver_signature_origin.sql", import.meta.url),
  );
  assert(/current_user::text in \('anon', 'authenticated'\)/.test(sql));
  assert(/exception when others then/.test(sql));
  assert(!/security definer/i.test(sql.replace(/--.*$/gm, "")), "must stay invoker or current_user is the owner");
});
