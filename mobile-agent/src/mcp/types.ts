/**
 * MCP-layer types (subtask 05).
 *
 * The MCP server wraps the ten `phone_*` tools from the subtask book. Each
 * tool is a thin, synchronous-for-the-client bridge into the Phone Bridge:
 * it never talks to Auto.js directly (约束 9) and never fabricates a
 * success (约束 10) — it submits a real task to the bridge and awaits the
 * phone's actual result (or a clear, typed error).
 *
 * The executor is decoupled from the bridge so the MCP layer can be tested
 * against a fake and run against the real `BridgeStore` (phone) interchangeably.
 */

/** A task handed from the MCP layer down to the phone, in bridge action terms. */
export interface BridgeActionRequest {
  /** Phone-side action name, e.g. "get_screenshot", "click", "launch_app". */
  action: string;
  /** Params passed verbatim to the phone executor (phone-runtime/actions.js). */
  params: unknown;
}

/** The outcome of a phone task, as recorded by the bridge. */
export interface PhoneTaskOutcome {
  taskId: string;
  success: boolean;
  /** Phone-reported data on success (action-specific shape). */
  data: unknown;
  /** Phone-reported error text on failure (action-specific code + detail). */
  error: string | null;
  /** Final bridge task status (e.g. "succeeded" | "failed" | "timeout"). */
  status: string;
}

export type OutcomeStatus = "succeeded" | "failed" | "timeout" | "cancelled" | "offline";

export interface PhoneTaskResult {
  ok: boolean;
  status: OutcomeStatus;
  taskId: string;
  data: unknown;
  error: string | null;
}

/**
 * Abstraction over the "submit + wait-for-real-result" channel that the MCP
 * tools use. `BridgeTaskExecutor` (executor.ts) is the production
 * implementation backed by a live Phone Bridge; tests may supply a fake.
 */
export interface PhoneExecutor {
  /**
   * Submit a phone action and resolve only when the phone has actually
   * reported a terminal result (or a clear, typed failure such as
   * device-offline / timeout). Never resolves with a fabricated success.
   */
  submit(req: BridgeActionRequest, opts?: { timeoutMs?: number }): Promise<PhoneTaskResult>;
  /** True when the target device is registered AND online right now. */
  isDeviceAvailable(): boolean;
}
