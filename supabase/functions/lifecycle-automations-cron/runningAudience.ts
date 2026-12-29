// Drops classes and camps that are NOT HAPPENING from a family email's audience.
//
// Closing a class does not change its registrations: a family waiting on a
// refund is still `confirmed`. The resolvers that start from registrations asked
// only about that, so on 2026-12-29 a class closed for low enrollment was a week
// away from telling its families "class starts soon".
//
// The rule is programRunning.ts's, not a second copy: draft and cancelled are
// not running. 'closed' IS running (sign-ups stopped, the class still meets), so
// those families must keep getting their emails. A status that rule does not
// know, or a null one, keeps today's behaviour and still sends: silently dropping
// a real class's welcome is the worse mistake.
//
// FOOTGUN: the caller must SELECT programs.status. Without it every row reads as
// unknown and nothing is dropped. runningAudience.test.ts pins the selects.
import { classifyProgramStatus } from "../_shared/programRunning.ts";

type WithStatus = { status?: string | null } | null | undefined;

/** True only when the program is definitely not happening (draft or cancelled). */
export function isNotRunning(program: WithStatus): boolean {
  return classifyProgramStatus(program?.status) === "not_running";
}

/** Registration rows (with their joined program) whose class or camp is happening. */
export function runningRegistrationsOnly<T extends { programs?: WithStatus }>(rows: readonly T[]): T[] {
  return rows.filter((r) => !isNotRunning(r.programs));
}
