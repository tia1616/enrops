// Pins the pickup and drop-off sentences in the camp welcome.
import { assertEquals, assert } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { campDayNotes, addonRegistrationIds, type BookedAddon } from "./campDayNotes.ts";

const addon = (registration_id: string, kind: string, status = "confirmed"): BookedAddon => ({
  registration_id, status,
  camp_addons: kind === "early_dropoff"
    ? { kind, start_time: "8:00 AM", end_time: "9:00 AM" } : { kind, start_time: "3:30 PM", end_time: "5:30 PM" },
});
const half = (id: string, program_id: string, over = {}) => ({ id, student_id: "s", program_id, status: "confirmed", payment_status: "paid", cancelled_at: null, ...over });
const pair = (halves: unknown[]) => ({
  am_program_id: "am", pm_program_id: "pm", am: { curriculum: "Robotics" }, pm: { curriculum: "Games", end_time: "3:30 PM" }, registrations: halves,
});
const plain = { id: "r1", students: { id: "s", first_name: "Sam" }, programs: { id: "am" } };
const sad = (pid: string, halves = [half("r1", "am"), half("r2", "pm")]) => ({
  ...plain, id: pid === "am" ? "r1" : "r2", programs: { id: pid }, program_pair_id: "p", program_pair: pair(halves),
});

Deno.test("no add-ons, no Stay All Day: says nothing", () => {
  assertEquals(campDayNotes(plain), { arrival: "", dismissal: "" });
});
Deno.test("confirmed add-ons give the times", () => {
  assertEquals(campDayNotes(plain, [addon("r1", "early_dropoff"), addon("r1", "late_pickup")]), {
    arrival: "Early drop-off: you can bring Sam from 8:00 AM.", dismissal: "Late pickup: pick up Sam by 5:30 PM.",
  });
});
Deno.test("pending is never stated as a time to turn up", () => {
  const n = campDayNotes(plain, [addon("r1", "early_dropoff", "pending"), addon("r1", "late_pickup", "pending")]);
  assert(n.arrival.includes("not confirmed yet") && n.dismissal.includes("not confirmed yet"));
});
Deno.test("one that isn't running, or another child's, is ignored", () => {
  assertEquals(campDayNotes(plain, [addon("r1", "late_pickup", "not_running"), addon("x", "late_pickup")]).dismissal, "");
});
Deno.test("Stay All Day morning email: camp end time without late pickup, late time with it", () => {
  assert(campDayNotes(sad("am")).dismissal.includes("afternoon camp at 3:30 PM, not"));
  const late = campDayNotes(sad("am"), [addon("r2", "late_pickup")]).dismissal;
  assert(late.includes("by 5:30 PM (late pickup), not") && !late.includes("3:30"));
  const pending = campDayNotes(sad("am"), [addon("r2", "late_pickup", "pending")]).dismissal;
  assert(pending.includes("at 3:30 PM, not") && pending.includes("5:30 PM is booked but not confirmed yet"));
});
Deno.test("Stay All Day afternoon email carries its own late pickup", () => {
  assertEquals(campDayNotes(sad("pm"), [addon("r2", "late_pickup")]).dismissal, "Late pickup: pick up Sam by 5:30 PM.");
});
Deno.test("other half gone: no all-day wording, own add-on still said", () => {
  const n = campDayNotes(sad("am", [half("r1", "am"), half("r2", "pm", { status: "cancelled" })]), [addon("r1", "early_dropoff")]);
  assertEquals(n, { arrival: "Early drop-off: you can bring Sam from 8:00 AM.", dismissal: "" });
});
Deno.test("asks for the other half's add-ons, not another child's", () => {
  assertEquals(addonRegistrationIds([sad("am", [half("r1", "am"), half("r2", "pm"), half("z", "pm", { student_id: "other" })])]).sort(), ["r1", "r2"]);
});
