/**
 * Device identity & trust model (subtask 11 — 设备身份验证).
 *
 * Architecture fact (stated honestly in the policy doc): the phone talks to
 * the PC one-way over a trusted LAN; there is no device certificate
 * exchange in Auto.js 6. Identity therefore rests on THREE layered,
 * verifiable facts, not on a single unproven claim:
 *
 *   1. a registered deviceId (the phone identifies itself at register/heartbeat);
 *   2. a shared access token guarding every /api/* call (MA_ACCESS_TOKEN);
 *   3. a TRUSTED-DEVICE allowlist — the Agent only ever dispatches work to
 *      the device it was configured to drive (config.deviceId /
 *      MA_DEVICE_ID). Other registered devices may observe but cannot
 *      receive Agent work.
 *
 * This module is pure state so tests can exercise every branch without a
 * live phone.
 */

export const DEVICE_ID_MAX = 128;

/** deviceId must be a non-empty string within the protocol cap. */
export function isValidDeviceId(v: unknown, max = DEVICE_ID_MAX): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");
}

export type DeviceAuthErrorCode =
  | "invalid_device_id"
  | "device_not_registered"
  | "device_not_trusted";

export interface DeviceAuthResult {
  ok: boolean;
  error?: DeviceAuthErrorCode;
}

/**
 * Decide whether a device may RECEIVE Agent work.
 * `registered` mirrors the bridge's registry (register/heartbeat observed);
 * `trusted` is the configured allowlist (the device the Agent targets).
 * A device must satisfy BOTH: unknown (unregistered) devices are rejected
 * before trust is even considered, and registered-but-untrusted devices may
 * observe but are never handed tasks.
 */
export function checkDeviceAuth(
  deviceId: string,
  registered: boolean,
  trusted: readonly string[],
): DeviceAuthResult {
  if (!isValidDeviceId(deviceId)) return { ok: false, error: "invalid_device_id" };
  if (!registered) return { ok: false, error: "device_not_registered" };
  if (!trusted.includes(deviceId)) return { ok: false, error: "device_not_trusted" };
  return { ok: true };
}

/** The single-device trust set used by the production Agent. */
export function trustedDeviceSet(deviceId: string): string[] {
  return isValidDeviceId(deviceId) ? [deviceId] : [];
}
