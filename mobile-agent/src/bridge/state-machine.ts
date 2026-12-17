/**
 * Explicit task state machine for the Phone Bridge (subtask 04).
 *
 * The 7 states from subtask book 04 (task status):
 *   pending | assigned | running | succeeded | failed | timeout | cancelled
 *
 * Legal transitions are fixed by the table below. Any attempt to move a
 * task to a non-legal state is rejected (throws InvalidTransitionError).
 * This is the single source of truth for status changes; the store never
 * assigns a status without going through assertTransition().
 */

export type TaskStatus =
  | "pending"
  | "assigned"
  | "running"
  | "succeeded"
  | "failed"
  | "timeout"
  | "cancelled";

export const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "assigned",
  "running",
  "succeeded",
  "failed",
  "timeout",
  "cancelled",
];

/** Terminal states: no legal transition out. */
export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  "succeeded",
  "failed",
  "timeout",
  "cancelled",
];

/** Legal next states per current state. Empty = terminal. */
export const VALID_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ["assigned", "cancelled"],
  assigned: ["running", "cancelled", "timeout"],
  running: ["succeeded", "failed", "timeout", "cancelled"],
  succeeded: [],
  failed: [],
  timeout: [],
  cancelled: [],
};

export class InvalidTransitionError extends Error {
  readonly from: TaskStatus;
  readonly to: TaskStatus;
  constructor(from: TaskStatus, to: TaskStatus) {
    super("illegal task status transition: " + from + " -> " + to);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Pure predicate: is "to" a legal next state from "from"? */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  const allowed = VALID_TRANSITIONS[from];
  if (allowed === undefined) return false;
  return allowed.includes(to);
}

/** Throw if "from -> to" is illegal. Terminal states reject everything. */
export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}

/** True when the state is terminal. */
export function isTerminal(s: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(s);
}

/** True when the task is still in flight (not terminal). */
export function isNonTerminal(s: TaskStatus): boolean {
  return !isTerminal(s);
}

/** Runtime type guard. */
export function isTaskStatus(v: unknown): v is TaskStatus {
  return typeof v === "string" && (ALL_TASK_STATUSES as readonly string[]).includes(v);
}

