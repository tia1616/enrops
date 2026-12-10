import { assert, assertEquals, assertNotEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildOtherParentCopies, copiesDue, copyContextKey, copyWhyLine, COPY_WINDOW_MS, type CopyableEntry, type OtherParent } from "./otherParentCopies.ts";

const entry = (over: Partial<CopyableEntry> = {}): CopyableEntry => ({
  context_key: "program:p1:parent:mom:student:s1",
  parent_id: "mom", parent_email: "mom@x.test", parent_first_name: "Mom",
  child_first_name: "Ada", children: [{ id: "s1", first_name: "Ada" }], ...over,
});
const other = (over: Partial<OtherParent> = {}): OtherParent => ({
  student_id: "s1", email: "dad@x.test", first_name: "Dad", parent_id: null, can_sign_in: false, ...over,
});

Deno.test("the other parent gets their own copy, greeted by their own name", async () => {
  const [c, ...rest] = await buildOtherParentCopies([entry()], [other()]);
  assertEquals(rest.length, 0);
  assertEquals([c.parent_email, c.parent_first_name, c.child_first_name, c.parent_id], ["dad@x.test", "Dad", "Ada", null]);
  assertEquals(c.copy_of, entry().context_key);
  assertNotEquals(c.context_key, entry().context_key);
});

Deno.test("an email whose resolver names no children gets no copies", async () => {
  assertEquals(await buildOtherParentCopies([entry({ children: undefined })], [other()]), []);
});

Deno.test("the parent already being emailed is never emailed twice", async () => {
  assertEquals(await buildOtherParentCopies([entry()], [other({ email: " MOM@x.test " })]), []);
});

Deno.test("both parents each registered a child: no second no-school email", async () => {
  const ns = (p: string, kid: string) => entry({
    context_key: `noschool:2026-12-21:program:p1:parent:${p}`, parent_id: p, parent_email: `${p}@x.test`,
    child_first_name: null, children: [{ id: kid, first_name: kid }],
  });
  const out = await buildOtherParentCopies([ns("mom", "s1"), ns("dad", "s2")], [other(), other({ student_id: "s2", email: "mom@x.test" })]);
  assertEquals(out, []);
});

Deno.test("two classes are two emails", async () => {
  const out = await buildOtherParentCopies([entry(), entry({ context_key: "program:p2:parent:mom:student:s1" })], [other()]);
  assertEquals(out.length, 2);
});

Deno.test("a sibling this adult is not on file for is never named to them", async () => {
  const e = entry({ child_first_name: "Ada and Ben", children: [{ id: "s1", first_name: "Ada" }, { id: "s2", first_name: "Ben" }] });
  const [c] = await buildOtherParentCopies([e], [other()]);
  assertEquals(c.child_first_name, "Ada");
  const [both] = await buildOtherParentCopies([e], [other(), other({ student_id: "s2" })]);
  assertEquals(both.child_first_name, "Ada and Ben");
});

Deno.test("photos go only to a parent who can sign in to see them", async () => {
  assertEquals(await buildOtherParentCopies([entry()], [other()], { signInOnly: true }), []);
  assertEquals((await buildOtherParentCopies([entry()], [other({ can_sign_in: true, parent_id: "dad" })], { signInOnly: true })).length, 1);
});

Deno.test("only a copy says why this person is getting it", async () => {
  assertEquals(copyWhyLine(entry()), "");
  const [c] = await buildOtherParentCopies([entry()], [other()]);
  assert(copyWhyLine(c).includes("for Ada. Not you?"));
  assert(copyWhyLine({ ...c, child_first_name: null }).includes("guardian. Not you?"));
});

Deno.test("a third adult on both families' children gets one copy under the same key every run", async () => {
  const ns = (p: string, kid: string) => entry({
    context_key: `noschool:2026-12-21:program:p1:parent:${p}`, parent_id: p, parent_email: `${p}@x.test`,
    child_first_name: null, children: [{ id: kid, first_name: kid }],
  });
  const step = [other({ email: "step@x.test" }), other({ student_id: "s2", email: "step@x.test" })];
  const a = await buildOtherParentCopies([ns("mom", "s1"), ns("dad", "s2")], step);
  const b = await buildOtherParentCopies([ns("dad", "s2"), ns("mom", "s1")], step);
  assertEquals(a.length, 1);
  assertEquals(a[0].context_key, b[0].context_key);
});

Deno.test("the ledger key carries no address and ignores its spelling", async () => {
  const k = await copyContextKey("program:p1", "Dad@x.test");
  assert(!k.includes("@") && !k.includes("dad"));
  assertEquals(k, await copyContextKey("program:p1", " dad@X.test"));
});

Deno.test("a copy goes with the first parent's email or just after, never weeks later", async () => {
  const now = Date.parse("2026-12-10T15:00:00Z");
  const [c] = await buildOtherParentCopies([entry()], [other()]);
  const base = (status: string, agoMs: number) =>
    new Map([[c.copy_of!, { status, attempts: 1, sentAt: new Date(now - agoMs).toISOString() }]]);
  assertEquals(copiesDue([c], new Map(), now).length, 1);
  assertEquals(copiesDue([c], base("sent", COPY_WINDOW_MS - 1), now).length, 1);
  assertEquals(copiesDue([c], base("sent", COPY_WINDOW_MS + 1), now).length, 0);
  assertEquals(copiesDue([c], base("failed", COPY_WINDOW_MS * 9), now).length, 1);
  // Held back on purpose for the first parent: held back for the other one too.
  assertEquals(copiesDue([c], base("skipped_throttle", 1000), now).length, 0);
  const retry = base("sent", COPY_WINDOW_MS * 9).set(c.context_key, { status: "failed", attempts: 1, sentAt: "" });
  assertEquals(copiesDue([c], retry, now).length, 1);
});
