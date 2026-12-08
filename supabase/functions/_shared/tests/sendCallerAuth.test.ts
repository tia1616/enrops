// The two email senders that run with verify_jwt = false
// (lifecycle-automations-cron, marketing-touchpoint-send) used to accept any
// caller holding the public anon key. Fixed 2026-12-08. These tests pin:
//   1. the machine-caller checks fail closed and compare exactly;
//   2. both senders run the caller check BEFORE any work, and the campaign
//      sender no longer trusts mode='send' or an unsigned role claim.
import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { bearerMatches, cronSecretMatches } from "../assertRole.ts";

const req = (headers: Record<string, string>) =>
  new Request("https://x.test/fn", { method: "POST", headers });

Deno.test("bearerMatches: exact service key passes", () => {
  assert(bearerMatches(req({ Authorization: "Bearer svc-key-123" }), "svc-key-123"));
});

Deno.test("bearerMatches: anon key, near-miss, empty and unset all refused", () => {
  assertEquals(bearerMatches(req({ Authorization: "Bearer anon-key" }), "svc-key-123"), false);
  assertEquals(bearerMatches(req({ Authorization: "Bearer svc-key-12" }), "svc-key-123"), false);
  assertEquals(bearerMatches(req({ Authorization: "Bearer " }), "svc-key-123"), false);
  assertEquals(bearerMatches(req({}), "svc-key-123"), false);
  // Unset key must never mean "open", even to a caller sending nothing.
  assertEquals(bearerMatches(req({}), undefined), false);
  assertEquals(bearerMatches(req({ Authorization: "Bearer " }), ""), false);
});

Deno.test("bearerMatches: a JWT that merely CLAIMS service_role is refused", () => {
  const forged = "eyJhbGciOiJIUzI1NiJ9." + btoa(JSON.stringify({ role: "service_role" })) + ".sig";
  assertEquals(bearerMatches(req({ Authorization: `Bearer ${forged}` }), "svc-key-123"), false);
});

Deno.test("cronSecretMatches: right secret passes, wrong/missing/unset refused", () => {
  assert(cronSecretMatches(req({ "X-Cron-Secret": "s3cret" }), "s3cret"));
  assert(cronSecretMatches(req({ "x-cron-secret": "s3cret" }), "s3cret")); // headers are case-insensitive
  assertEquals(cronSecretMatches(req({ "X-Cron-Secret": "nope" }), "s3cret"), false);
  assertEquals(cronSecretMatches(req({}), "s3cret"), false);
  assertEquals(cronSecretMatches(req({ "X-Cron-Secret": "" }), ""), false);
  assertEquals(cronSecretMatches(req({ "X-Cron-Secret": "x" }), undefined), false);
});

const LIFECYCLE = Deno.readTextFileSync("supabase/functions/lifecycle-automations-cron/index.ts");
const CAMPAIGN = Deno.readTextFileSync("supabase/functions/marketing-touchpoint-send/index.ts");

Deno.test("lifecycle-automations-cron gates every request before any work", () => {
  const gate = LIFECYCLE.indexOf("const machineCaller = isServiceRoleCaller(req) || hasCronSecret(req);");
  assert(gate > 0, "caller gate missing");
  // The gate must come before the first thing that sends or sweeps.
  for (const work of ["runTestSend(supabase", "runPreview(supabase", "runWaitlistSweep(supabase"]) {
    const at = LIFECYCLE.indexOf(work);
    assert(at > gate, `${work} runs before the caller gate`);
  }
  // Non-machine callers get through ONLY as an editor of that org.
  assert(LIFECYCLE.includes('assertRole(supabase, who.caller.authUserId, editorParams.organization_id, "edit")'));
});

Deno.test("marketing-touchpoint-send no longer trusts mode='send' or an unsigned role claim", () => {
  assert(!CAMPAIGN.includes("decodeJwtPayload"), "unsigned JWT decode is back");
  assert(CAMPAIGN.includes("if (isServiceRoleCaller(req))"), "service-key check missing");
  const svc = CAMPAIGN.indexOf("if (isServiceRoleCaller(req))");
  const sendRefused = CAMPAIGN.indexOf('if (body.mode === "send") {\n    return { ok: false');
  assert(sendRefused > svc, "mode='send' must be refused for anyone who is not the service key");
});

Deno.test("stripe-webhook calls lifecycle event mode with the service key, never the anon key", () => {
  const WEBHOOK = Deno.readTextFileSync("supabase/functions/stripe-webhook/index.ts");
  const at = WEBHOOK.indexOf("functions/v1/lifecycle-automations-cron");
  assert(at > 0, "event-mode call moved; update this test");
  const call = WEBHOOK.slice(at, at + 400);
  assert(call.includes("Bearer ${SERVICE_ROLE_KEY}"), "event-mode call must send the service key");
  assert(!WEBHOOK.includes("SUPABASE_ANON_KEY"), "anon key is back in stripe-webhook");
});

Deno.test("marketing-touchpoint-send only delivers an approved, sending, claimed touchpoint", () => {
  assert(CAMPAIGN.includes('!campaign.approved_at || campaign.status !== "sending"'));
  assert(CAMPAIGN.includes('touchpoint.status !== "sending"'));
  const guard = CAMPAIGN.indexOf('touchpoint.status !== "sending"');
  const firstRecipientRead = CAMPAIGN.indexOf('rpc("get_campaign_recipients"');
  assert(firstRecipientRead > 0, "recipient read moved; update this test");
  assert(guard < firstRecipientRead, "send guard must run before recipients load");
});
