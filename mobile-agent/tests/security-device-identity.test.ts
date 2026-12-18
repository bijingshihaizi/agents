/**
 * Subtask 11 — device identity & trust model tests.
 *
 * 设备身份验证: a device may only RECEIVE agent work when it is
 * (a) a well-formed id, (b) registered with the bridge, and
 * (c) on the trusted-device allowlist.
 */
import { describe, it, expect } from "vitest";
import {
  isValidDeviceId,
  checkDeviceAuth,
  trustedDeviceSet,
} from "../src/security/device-identity.js";

describe("isValidDeviceId", () => {
  it("accepts a normal device id", () => {
    expect(isValidDeviceId("sea-al00")).toBe(true);
  });
  it("rejects empty, non-string, NUL and over-cap values", () => {
    expect(isValidDeviceId("")).toBe(false);
    expect(isValidDeviceId(undefined)).toBe(false);
    expect(isValidDeviceId(42)).toBe(false);
    expect(isValidDeviceId("bad\0id")).toBe(false);
    expect(isValidDeviceId("x".repeat(5000), 128)).toBe(false);
  });
});

describe("trustedDeviceSet", () => {
  it("holds the single configured device", () => {
    expect(trustedDeviceSet("sea-al00")).toEqual(["sea-al00"]);
  });
  it("is empty for an invalid id", () => {
    expect(trustedDeviceSet("")).toEqual([]);
  });
});

describe("checkDeviceAuth", () => {
  const trusted = ["sea-al00"];
  it("allows a registered AND trusted device", () => {
    expect(checkDeviceAuth("sea-al00", true, trusted)).toEqual({ ok: true });
  });
  it("rejects an unregistered device before trust is considered", () => {
    expect(checkDeviceAuth("sea-al00", false, trusted)).toEqual({ ok: false, error: "device_not_registered" });
  });
  it("rejects a registered but untrusted device (may observe, never receive)", () => {
    const r = checkDeviceAuth("other-phone", true, trusted);
    expect(r).toEqual({ ok: false, error: "device_not_trusted" });
  });
  it("rejects an invalid device id", () => {
    expect(checkDeviceAuth("", true, trusted).error).toBe("invalid_device_id");
  });
});
