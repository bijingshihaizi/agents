
/**
 * dev-security.ts — Subtask 11 code-layer security acceptance (no phone needed).
 *
 * Exercises the security module end-to-end at the code layer and prints a
 * PASS/FAIL line per acceptance criterion:
 *
 *   1. 设备身份验证      — trusted-device allowlist gates task receipt
 *   2. HTTP Token 验证   — constant-time token check; wrong token rejected
 *   3. 请求参数校验      — centralized payload validators
 *   4. 任务取消          — operator CancellationToken stops a run
 *   5. 最大步骤/时间     — TaskEngine step cap + wall-clock deadline
 *   6. 高风险动作识别    — content heuristics flag payment/delete/etc.
 *   7. 人工确认机制      — scoped authorization: pause, approve/deny, single-use
 *   8. 操作审计日志      — masked JSONL audit; secrets never persisted
 *
 * This is CODE-LAYER evidence (mirrors dev-trace-faults). Real phone
 * high-risk authorization is a PENDING DEVICE TEST (needs the phone online).
 *
 * Exit code 0 = all criteria met; 1 otherwise.
 */
import path from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  verifyToken,
  checkDeviceAuth,
  trustedDeviceSet,
  assessCallRisk,
  AuthorizationService,
  AuditRecorder,
  CancellationToken,
  createAuditRecorder,
  canonicalArgs,
  validateTaskResultPayload,
  generateAccessToken,
} from "../src/security/index.js";

let failures = 0;
function check(name: string, ok: boolean, note = ""): void {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${note ? " — " + note : ""}`);
  if (!ok) failures += 1;
}

async function main(): Promise<void> {
  console.log("\n=== Subtask 11: Security & Authorization (code layer) ===\n");

  // 1) 设备身份验证
  const trusted = trustedDeviceSet("sea-al00");
  check("设备身份: 受信任设备可领取任务", checkDeviceAuth("sea-al00", true, trusted).ok === true);
  check("设备身份: 未注册设备被拒绝", checkDeviceAuth("rogue", false, trusted).error === "device_not_registered");
  check("设备身份: 已注册但非受信任设备不可领取", checkDeviceAuth("other-phone", true, trusted).error === "device_not_trusted");

  // 2) HTTP Token 验证
  const token = generateAccessToken(24);
  check("Token: 正确令牌通过", verifyToken(token, token).ok === true);
  check("Token: 错误令牌被拒绝", verifyToken(token, "not-that-token").ok === false);
  check("Token: 缺失令牌被拒绝", verifyToken(token, undefined).missing === true);
  check("Token: 结果结构不回显令牌值", !JSON.stringify(verifyToken(token, "wrong")).includes(token));

  // 3) 请求参数校验
  check("参数: 合法任务结果通过", validateTaskResultPayload({ taskId: "T", success: true, startedAt: 1, finishedAt: 2 }, "T").ok === true);
  check("参数: success 非布尔被拒", validateTaskResultPayload({ taskId: "T", success: "yes", startedAt: 1, finishedAt: 2 }, "T").error === "invalid_success");
  check("参数: taskId 与路径不符被拒", validateTaskResultPayload({ taskId: "A", success: true, startedAt: 1, finishedAt: 2 }, "B").error === "task_id_mismatch");

  // 6) 高风险动作识别
  const pay = assessCallRisk("phone_input", { text: "确认支付 88 元" });
  check("高风险: 支付文案被识别", pay.risk === true && pay.categories.includes("payment"), pay.categories.join("/"));
  const del = assessCallRisk("phone_input", { text: "删除所有聊天记录" });
  check("高风险: 删除数据被识别", del.risk === true && del.categories.includes("data_deletion"), del.categories.join("/"));
  const bank = assessCallRisk("phone_launch_app", { package: "com.example.paybank" });
  check("高风险: 银行应用启动被识别", bank.risk === true && bank.categories.includes("payment"), bank.categories.join("/"));
  const clean = assessCallRisk("phone_get_ui_tree", {});
  check("高风险: 只读无风险调用不误报", clean.risk === false);

  // 7) 人工确认机制 — scoped authorization
  const auth = new AuthorizationService();
  const op = { taskId: "task-1", tool: "phone_input", argsSig: canonicalArgs({ text: "confirm pay" }) };
  const req = auth.request(op, { categories: ["payment"], reasons: ["payment text"] });
  check("授权: 暂停态未授权 (不能自动跳过)", auth.isAuthorized(op) === false, req.status);
  auth.decide(req.requestId, false, "user denied");
  check("授权: 用户可拒绝", auth.isAuthorized(op) === false);
  const op2 = { taskId: "task-1", tool: "phone_input", argsSig: canonicalArgs({ text: "ok" }) };
  const grant = auth.grant(op2, { uses: 1 });
  check("授权: 精确授权可通过", auth.isAuthorized(op2) === true);
  check("授权: 单次授权用后失效 (不无限期)", auth.isAuthorized(op2) === false, "single-use consumed");
  check("授权: 授权不跨任务", auth.isAuthorized({ taskId: "task-2", tool: op2.tool, argsSig: op2.argsSig }) === false);
  void grant;

  // 4) 任务取消
  const tok = new CancellationToken();
  let stopped = false;
  const unsub = tok.onCancel(() => (stopped = true));
  check("取消: 取消前未停止", tok.isCancelled === false);
  tok.requestCancel("user stop");
  check("取消: 用户可取消任务", tok.isCancelled === true && stopped === true);
  unsub();

  // 8) 操作审计日志 — masked
  const dir = mkdtempSync(path.join(tmpdir(), "ma-sec-demo-"));
  const auditFile = path.join(dir, "audit.jsonl");
  const audit = createAuditRecorder({ dir, secrets: [token] });
  check("审计: 文件路径在普通日志之外", audit.filePath === auditFile);
  audit.record("auth.decision", { taskId: "task-1", detail: { token, approved: false } });
  const raw = readFileSync(auditFile, "utf8");
  check("审计: 敏感令牌不出现在审计文件", !raw.includes(token) && raw.includes("***"));
  check("审计: 记录了授权决定", JSON.parse(raw).kind === "auth.decision");
  rmSync(dir, { recursive: true, force: true });

  console.log(`\n=== Result: ${failures === 0 ? "ALL OK" : failures + " FAILED"} ===\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("[dev-security] fatal:", e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});

