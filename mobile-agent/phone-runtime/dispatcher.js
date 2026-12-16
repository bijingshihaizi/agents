/**
 * phone-runtime/dispatcher.js — 子任务 03 的独立动作分发器。
 *
 * 职责（子任务书 03：“必须建立独立的动作分发器”）：
 *  - executeAction(action, params, opts?) -> 统一结果 { success, action,
 *    data, error }。所有 12 个动作的查表与执行都走这里，不散落在轮询
 *    循环里（bridge.js 的主循环只做 HTTP/超时管理，不接触动作细节）。
 *  - 未知动作 -> 明确失败（invalid_action），不静默。
 *  - 统一超时保护：每个动作在 deadlineMs 之前必须自行结束；分发器在
 *    返回前再核一次 deadline，超过则以 action_timeout 收口（动作实现
 *    内部分片检查 + 这里的外层收口，双层保险）。
 *  - 动作内部的意外异常一律捕获为 action_exception，不让脚本崩溃。
 *
 * 运行环境：Auto.js 6 脚本（CommonJS）。Node 单元测试中用
 *  fakeGlobals 桩掉 Auto.js 全局后再 require。
 */

var actions = require("./actions.js");

/**
 * 执行一个动作。
 *
 * @param {string} action 动作名（见 actions.ACTION_NAMES）。
 * @param {object|null} params 动作参数。
 * @param {object} [opts]
 *   - deadlineMs {number} 绝对时间戳（Date.now() 基准），超时收口用。
 * @returns {{ success: boolean, action: string, data: object|null, error: string|null }}
 */
function executeAction(action, params, opts) {
  var opts2 = (opts && typeof opts === "object") ? opts : {};
  var deadlineMs = Number.isFinite(opts2.deadlineMs) ? opts2.deadlineMs : null;

  if (typeof action !== "string" || action === "") {
    return { success: false, action: "unknown", data: null, error: "invalid_action: action must be a non-empty string" };
  }
  var impl = actions.ACTIONS[action];
  if (typeof impl !== "function") {
    return {
      success: false,
      action: action,
      data: null,
      error: "unknown_action: '" + action + "' is not registered; available: " + actions.ACTION_NAMES.join(", ")
    };
  }

  var result;
  try {
    result = impl(params, deadlineMs);
  } catch (e) {
    var msg = (e && e.message) ? e.message : String(e);
    result = { success: false, action: action, data: null, error: "action_exception: " + msg };
  }

  // 形状归一：任何实现漏字段都补齐，保证对外契约恒定。
  if (result === null || typeof result !== "object") {
    result = { success: false, action: action, data: null, error: "action_exception: implementation returned non-object" };
  }
  if (typeof result.success !== "boolean") result.success = false;
  if (result.action === undefined) result.action = action;
  if (result.data === undefined) result.data = null;
  if (result.error === undefined) result.error = null;

  // 外层超时收口：动作返回时已越 deadline（例如等待类动作睡过界）。
  if (result.success && deadlineMs !== null && Date.now() > deadlineMs) {
    result.success = false;
    result.error = "action_timeout: finished at " + Date.now() + " after deadline " + deadlineMs;
  }

  return result;
}

/** 列出已注册的动作名（只读快照）。 */
function listActions() {
  return actions.ACTION_NAMES.slice();
}

module.exports = {
  executeAction: executeAction,
  listActions: listActions,
  actions: actions
};