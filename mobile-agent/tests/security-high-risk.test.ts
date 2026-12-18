/**
 * Subtask 11 — high-risk action identification tests.
 *
 * The detector emits CANDIDATES (risk classes that "look" dangerous); the
 * authorization gate is what actually pauses. These tests pin the detectors
 * to the subtask book's classes: 支付 / 删除数据 / 发布内容 / 发送消息 /
 * 修改账号安全设置 / 法律经济后果.
 */
import { describe, it, expect } from "vitest";
import { assessCallRisk, READ_ONLY_RISK_TOOLS } from "../src/security/high-risk.js";

describe("assessCallRisk — launch_app package rules", () => {
  it("flags a banking app launch as payment/legal", () => {
    const f = assessCallRisk("phone_launch_app", { package: "com.example.paybank" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("payment");
    expect(f.categories).toContain("legal_finance");
  });
  it("flags system settings launch as security_settings candidate", () => {
    const f = assessCallRisk("phone_launch_app", { package: "com.android.settings" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("security_settings");
  });
  it("does NOT flag an ordinary app launch", () => {
    const f = assessCallRisk("phone_launch_app", { package: "com.example.notes" });
    expect(f.risk).toBe(false);
    expect(f.categories).toEqual([]);
  });
  it("flags by human app name too", () => {
    const f = assessCallRisk("phone_launch_app", { name: "PayPal 支付" });
    expect(f.risk).toBe(true);
  });
});

describe("assessCallRisk — input_text rules", () => {
  it("flags payment text", () => {
    const f = assessCallRisk("phone_input", { text: "确认支付 100 元" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("payment");
  });
  it("flags message-sending text", () => {
    const f = assessCallRisk("phone_input", { text: "发送这条消息给老板" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("send_message");
  });
  it("flags data deletion text", () => {
    const f = assessCallRisk("phone_input", { text: "删除所有聊天记录" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("data_deletion");
  });
  it("flags account-security text", () => {
    const f = assessCallRisk("phone_input", { text: "修改登录密码" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("security_settings");
  });
  it("does NOT flag harmless text", () => {
    const f = assessCallRisk("phone_input", { text: "今天天气真不错" });
    expect(f.risk).toBe(false);
  });
  it("reports not inspected when args is not an object", () => {
    const f = assessCallRisk("phone_input", undefined as unknown as Record<string, unknown>);
    expect(f.inspected).toBe(false);
  });
});

describe("assessCallRisk — task-context rule", () => {
  it("flags every call when the task text itself is high-risk", () => {
    const f = assessCallRisk("phone_click", { x: 100, y: 100 }, { taskText: "帮我删除全部照片并清空相册" });
    expect(f.risk).toBe(true);
    expect(f.categories).toContain("data_deletion");
  });
  it("a plain read-only call without risky context stays clean", () => {
    const f = assessCallRisk("phone_get_ui_tree", {});
    expect(f.risk).toBe(false);
    expect(READ_ONLY_RISK_TOOLS.has("phone_get_ui_tree")).toBe(true);
  });
});
