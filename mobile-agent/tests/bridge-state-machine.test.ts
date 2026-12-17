import { describe, it, expect } from "vitest";
import {
  ALL_TASK_STATUSES,
  TERMINAL_STATUSES,
  VALID_TRANSITIONS,
  canTransition,
  assertTransition,
  isTerminal,
  isNonTerminal,
  isTaskStatus,
  InvalidTransitionError,
} from "../src/bridge/state-machine.js";

describe("task state machine (subtask 04)", () => {
  it("exposes exactly the 7 documented states", () => {
    expect([...ALL_TASK_STATUSES].sort()).toEqual(
      ["assigned", "cancelled", "failed", "pending", "running", "succeeded", "timeout"].sort(),
    );
    expect(TERMINAL_STATUSES).toEqual(["succeeded", "failed", "timeout", "cancelled"]);
  });

  it("every terminal state has an empty transition list", () => {
    for (const s of TERMINAL_STATUSES) {
      expect(VALID_TRANSITIONS[s]).toEqual([]);
    }
  });

  it("enforces the documented legal transitions", () => {
    expect(canTransition("pending", "assigned")).toBe(true);
    expect(canTransition("pending", "cancelled")).toBe(true);
    expect(canTransition("pending", "running")).toBe(false);
    expect(canTransition("pending", "succeeded")).toBe(false);

    expect(canTransition("assigned", "running")).toBe(true);
    expect(canTransition("assigned", "cancelled")).toBe(true);
    expect(canTransition("assigned", "timeout")).toBe(true);
    expect(canTransition("assigned", "succeeded")).toBe(false);

    expect(canTransition("running", "succeeded")).toBe(true);
    expect(canTransition("running", "failed")).toBe(true);
    expect(canTransition("running", "timeout")).toBe(true);
    expect(canTransition("running", "cancelled")).toBe(true); // operator/force cancel
    expect(canTransition("running", "assigned")).toBe(false);

    for (const t of TERMINAL_STATUSES) {
      expect(canTransition(t, "pending")).toBe(false);
      expect(canTransition(t, "assigned")).toBe(false);
      expect(canTransition(t, "running")).toBe(false);
      expect(canTransition(t, "timeout")).toBe(false);
    }
  });

  it("assertTransition throws InvalidTransitionError on illegal moves", () => {
    expect(() => assertTransition("pending", "assigned")).not.toThrow();
    let threw: unknown = null;
    try {
      assertTransition("pending", "running");
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeInstanceOf(InvalidTransitionError);
    const err = threw as InvalidTransitionError;
    expect(err.from).toBe("pending");
    expect(err.to).toBe("running");
  });

  it("terminal states reject all outgoing transitions", () => {
    for (const t of TERMINAL_STATUSES) {
      for (const s of ALL_TASK_STATUSES) {
        expect(() => assertTransition(t, s)).toThrow(InvalidTransitionError);
      }
    }
  });

  it("isTerminal / isNonTerminal are complementary", () => {
    for (const s of ALL_TASK_STATUSES) {
      expect(isTerminal(s)).toBe(TERMINAL_STATUSES.includes(s));
      expect(isNonTerminal(s)).toBe(!TERMINAL_STATUSES.includes(s));
    }
  });

  it("isTaskStatus type-guards against junk", () => {
    expect(isTaskStatus("pending")).toBe(true);
    expect(isTaskStatus("in_progress")).toBe(false);
    expect(isTaskStatus("completed")).toBe(false);
    expect(isTaskStatus("")).toBe(false);
    expect(isTaskStatus(123)).toBe(false);
    expect(isTaskStatus(null)).toBe(false);
  });
});

