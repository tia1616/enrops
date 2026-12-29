import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { isNotRunning, runningRegistrationsOnly } from "./runningAudience.ts";

Deno.test("a cancelled or draft class sends its families nothing", () => {
  assertEquals(runningRegistrationsOnly([
    { id: "cancelled", programs: { status: "cancelled" } },
    { id: "draft", programs: { status: "draft" } },
    { id: "open", programs: { status: "open" } },
  ]).map((r) => r.id), ["open"]);
});

Deno.test("closed still meets, so its families keep their emails", () => {
  assert(!isNotRunning({ status: "closed" }));
});

Deno.test("a null or unknown status keeps sending", () => {
  assert(!isNotRunning({ status: null }));
  assert(!isNotRunning({ status: "something_new" }));
});

// The filter only works if status was selected, and a missing column fails
// silently. So pin each resolver that mails families by registration: it must
// select status AND apply the rule.
const src = (await Deno.readTextFile(new URL("./index.ts", import.meta.url))).replace(/\r\n/g, "\n");
function body(name: string): string {
  const start = src.indexOf(`async function ${name}(`);
  assert(start >= 0, `${name} not found`);
  const end = src.indexOf("\n}\n", start);
  assert(end > start, `${name} has no end`);
  return src.slice(start, end);
}
for (const name of [
  "resolveWelcomeAudience",
  "resolveCampProgramWelcome",
  "resolveCheckInAudience",
  "resolveRecapAudience",
  "resolveReviewRequestAudience",
]) {
  Deno.test(`${name} selects the class status and drops classes that are not running`, () => {
    const b = body(name);
    assert(/id, curriculum, status,/.test(b), "programs.status is not selected");
    assert(/runningRegistrationsOnly\(|isNotRunning\(/.test(b), "the rule is not applied");
  });
}
