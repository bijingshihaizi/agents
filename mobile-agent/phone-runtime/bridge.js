/**
 * phone-runtime/bridge.js — Auto.js 6 手机端 HTTP 通信（子任务 02）
 *
 * 角色：手机端轮询器（poller）。
 *  - 启动时向电脑端注册设备（/api/devices/register）。
 *  - 定期拉取待执行任务（/api/tasks/next?deviceId=...），解析 JSON。
 *  - 执行测试动作（echo / sleep / device_info），并把结果 POST 回电脑
 *    （/api/tasks/<taskId>/result）。
 *  - 每个轮询周期附带一次心跳（/api/devices/heartbeat）。
 *  - 网络失败时有限次重试（带退避）；连续失败达到上限后停止脚本，
 *    不做无限重试；断网恢复后重新运行本脚本即可恢复通信。
 *
 * 运行方式：在 Auto.js 6 中运行本脚本（普通非 UI 脚本，无需无障碍权限，
 * 因为本子任务只做 HTTP 通信）。运行前请先填写下方 CONFIG。
 *
 * 注意：本文件使用 Auto.js 6 全局（httpClient / device / log / files / JSON /
 * Date）。所有带 VERIFY#n 注释的调用点，需要按 docs/02-phone-bridge-test.md
 * 的清单在实机上逐项验证，验证通过前不得视为已支持。
 */
"use strict";

// 子任务 03：真实手机操作动作由独立分发器执行（phone-runtime/dispatcher.js）。
// 本文件主循环仍只负责 HTTP/超时/防重复；动作细节不写进轮询循环。
var dispatcher = require("./dispatcher.js");

// ---------------------------------------------------------------------------
// CONFIG — 每次部署前必须修改 BRIDGE_BASE_URL 为电脑端实际局域网地址。
// 电脑端 IP 不写死在代码逻辑里，只在这里手工填写（任务书约束）。
// ---------------------------------------------------------------------------
var CONFIG = {
  BRIDGE_BASE_URL: "http://192.168.5.3:8130", // TODO 部署前修改；可选 覆盖文件 config.json
  DEVICE_ID: "sea-al00",
  ACCESS_TOKEN: "",          // 与电脑端 MA_ACCESS_TOKEN 保持一致；留空表示无鉴权
  POLL_INTERVAL_MS: 3000,   // 两次任务轮询间隔
  REQUEST_TIMEOUT_MS: 10000,// 每个 HTTP 请求客户端超时
  MAX_ATTEMPTS: 3,          // 单次请求最多重试次数（含首次）
  RETRY_BACKOFF_MS: 1000,  // 重试退避基数：1s, 2s, 4s...
  RETRY_BACKOFF_CAP_MS: 5000,
  HEARTBEAT_EVERY_N_POLLS: 2, // 每 N 次轮询发一次心跳
  MAX_CONSECUTIVE_FAILURES: 5, // 连续 N 个周期失败后停止脚本（不无限重试）
  MAX_SLEEP_ACTION_MS: 60000,  // sleep 动作最多睡多久（保护）
  LOG_BODY_PREVIEW_MAX: 200,   // 日志里响应体最多打印多少字符
  // 可选：用脚本目录下的 config.json 覆盖上面除 DEVICE_ID 外的字段
  CONFIG_FILE: "config.json"
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
var reqCounter = 0;

function newReqId() {
  reqCounter += 1;
  return "req-" + Date.now() + "-" + reqCounter + "-" + Math.floor(Math.random() * 1e6);
}

function logTag(level, msg, data) {
  var line = "[" + CONFIG.DEVICE_ID + "] " + msg;

  if (data !== undefined && data !== null) {
    try {
      line += " " + JSON.stringify(data).substring(0, 300);
    } catch (e) {
      line += " " + String(data);
    }
  }

  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function clamp(v, lo, hi) {
  if (typeof v !== "number" || isNaN(v)) return lo;
  return Math.min(Math.max(v, lo), hi);
}

// ---------------------------------------------------------------------------
// HTTP 层（所有 Auto.js 6 httpClient 调用点都集中在这里，便于实机验证）
// ---------------------------------------------------------------------------

/**
 * 发起一次 HTTP 请求并阻塞等待结果（Promise -> 同步结果对象）。
 * Auto.js 6 的 httpClient.request 返回 Promise，这里用 sleep 轮询等它 settle，
 * 保证整个轮询循环是顺序执行的（Auto.js 6 脚本主线程模型）。
 *
 * @returns {{ok: boolean, status: number|null, bodyText: string|null,
 *            error: string|null, durationMs: number}}
 */
function httpCall(method, path, data, timeoutMs) {
  var url = CONFIG.BRIDGE_BASE_URL + path;

  var headers = {
    "Content-Type": "application/json",
    "X-MA-Req": newReqId()
  };

  if (CONFIG.ACCESS_TOKEN !== "") {
    headers["X-MA-Token"] = CONFIG.ACCESS_TOKEN;
  }

  var started = Date.now();

  var out = {
    ok: false,
    status: null,
    bodyText: null,
    error: null,
    durationMs: 0
  };

  try {
    var options = {
      method: method,
      headers: headers,
      contentType: "application/json",
      timeout: timeoutMs
    };

    if (data !== null && data !== undefined) {
      options.body = JSON.stringify(data);
    }

    // Auto.js 6 原生 HTTP 同步请求
    var res = http.request(url, options);

    out.status = res.statusCode;
    out.bodyText = res.body.string();
    out.ok = res.statusCode >= 200 && res.statusCode < 300;

  } catch (e) {
    out.error = (e && e.message) ? e.message : String(e);
  }

  out.durationMs = Date.now() - started;

  return out;
}

/**
 * 带有限重试的请求。最多 MAX_ATTEMPTS 次，指数退避（有上限）。
 * 4xx（除 429 外）不重试：这类错误重试也不会成功。
 */
function httpCallWithRetry(method, path, data, needSuccess) {
  var last = { ok: false, status: null, bodyText: null, error: null, durationMs: 0 };
  for (var attempt = 1; attempt <= CONFIG.MAX_ATTEMPTS; attempt++) {
    last = httpCall(method, path, data, CONFIG.REQUEST_TIMEOUT_MS);
    if (last.ok) {
      return last;
    }
    var retryable = last.error !== null || last.status === null || last.status >= 500 || last.status === 429;
    if (!retryable || attempt === CONFIG.MAX_ATTEMPTS) {
      break;
    }
    var backoff = Math.min(CONFIG.RETRY_BACKOFF_MS * Math.pow(2, attempt - 1), CONFIG.RETRY_BACKOFF_CAP_MS);
    logTag("warn", "request failed, retrying", { method: method, path: path, attempt: attempt, status: last.status, error: last.error, backoffMs: backoff });
    sleep(backoff);
  }
  if (needSuccess !== false) {
    logTag("error", "request failed after " + CONFIG.MAX_ATTEMPTS + " attempts", { method: method, path: path, status: last.status, error: last.error });
  }
  return last;
}

function parseJsonSafe(text) {
  if (text === null || text === undefined || text === "") return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 任务执行（本子任务只实现 3 个“真实可验证”的测试动作；
// 真实手机操作动作在子任务 03 中实现）
// ---------------------------------------------------------------------------

function executeTask(task) {
  var startedAt = new Date().toISOString();
  var startedMs = Date.now();
  var success = false;
  var result = null;
  var error = null;

  var params = task.params || {};
  switch (task.action) {
    case "echo":
      success = true;
      result = { echo: params.message !== undefined ? params.message : null };
      break;

    case "sleep": {
      var ms = clamp(Number(params.ms), 0, CONFIG.MAX_SLEEP_ACTION_MS);
      logTag("info", "executing sleep action", { ms: ms });
      sleep(ms); // 真实睡眠
      success = true;
      result = { sleptMs: ms };
      break;
    }

    case "device_info":
      // VERIFY#3: 探测 Auto.js 6 真实可用的设备/屏幕字段。
      // 首轮实测(2026-12-16 20:24):原假设的 device.info 嵌套结构返回空对象
      // (result={}),说明 device.info.model 等字段不存在(未抛异常,只是 undefined)。
      // 改为逐项防御式探测 Auto.js 标准字段(device.model/brand/manufacturer/
      // sdkInt,screen.width/height)并标注 available,便于实机确认真实字段。
      success = true;
      var info = {};
      var available = {};
      try {
        if (typeof device !== "undefined" && device !== null) {
          info.model = device.model;
          info.brand = device.brand;
          info.manufacturer = device.manufacturer;
          info.sdkInt = device.sdkInt;
        }
      } catch (e) {
        info.deviceError = String(e);
      }
      try {
        if (typeof screen !== "undefined" && screen !== null) {
          info.screenWidth = screen.width;
          info.screenHeight = screen.height;
        }
      } catch (e) {
        info.screenError = String(e);
      }
      // 2026-12-16 20:30 实测：screen 全局的 width/height 在本 Auto.js 6 环境取不到，
      // 追加 getScreenResolution() 探测（返回 [width, height]）；若仍取不到，
      // 子任务 03 用控件树根节点尺寸兜底。此处只做探测记录，不假设其存在。
      try {
        if (typeof getScreenResolution === "function") {
          var res = getScreenResolution();
          if (res && res.length >= 2) {
            info.screenWidth = res[0];
            info.screenHeight = res[1];
          }
        }
      } catch (e) {
        info.screenError = (info.screenError ? info.screenError + "; " : "") + "getScreenResolution: " + String(e);
      }
      var probeKeys = ["model", "brand", "manufacturer", "sdkInt", "screenWidth", "screenHeight"];
      for (var pki = 0; pki < probeKeys.length; pki++) {
        var pk = probeKeys[pki];
        available[pk] = (info[pk] !== undefined && info[pk] !== null);
      }
      info.available = available;
      info.probeNote = "device: model/brand/manufacturer/sdkInt; screen: screen.width/height + getScreenResolution()";
      result = info;
      break;

    // 子任务 03：Auto.js 6 手机执行器的 12 个标准动作，统一经 dispatcher 执行。
    // executeAction 自带参数校验/超时收口；超时时动作返回 action_timeout。
    case "get_device_info":
    case "get_screenshot":
    case "get_ui_tree":
    case "click":
    case "click_control":
    case "long_press":
    case "swipe":
    case "input_text":
    case "back":
    case "launch_app":
    case "wait":
    case "get_app_state": {
      var deadlineMs = Date.now() + Math.max(0, Number(task.timeoutMs) || 0);
      var ar = dispatcher.executeAction(task.action, params, { deadlineMs: deadlineMs });
      success = ar.success;
      result = ar.data;
      error = ar.error;
      break;
    }

    default:
      error = "unknown_action: " + String(task.action);
      result = null;
      break;
  }

  var finishedAt = new Date().toISOString();
  return {
    taskId: task.taskId,
    success: success,
    result: result,
    error: error,
    startedAt: startedAt,
    finishedAt: finishedAt,
    durationMs: Date.now() - startedMs
  };
}

// ---------------------------------------------------------------------------
// 防重复执行：记住最近 N 个“已经回传过结果”的 taskId
// （PC 端本身也保证同一任务只下发一次；这里只是双重保险）
// ---------------------------------------------------------------------------

var reportedTaskIds = [];
var REPORTED_KEEP = 64;

function alreadyReported(taskId) {
  for (var i = 0; i < reportedTaskIds.length; i++) {
    if (reportedTaskIds[i] === taskId) return true;
  }
  return false;
}

function markReported(taskId) {
  reportedTaskIds.push(taskId);
  if (reportedTaskIds.length > REPORTED_KEEP) {
    reportedTaskIds.shift();
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function tryRegister() {
  var r = httpCallWithRetry("POST", "/api/devices/register", { deviceId: CONFIG.DEVICE_ID });
  if (!r.ok) return false;
  var parsed = parseJsonSafe(r.bodyText);
  if (!parsed || parsed.ok !== true) {
    logTag("error", "register response malformed", { status: r.status, body: String(r.bodyText).substring(0, CONFIG.LOG_BODY_PREVIEW_MAX) });
    return false;
  }
  logTag("info", "device registered", { registered: parsed.registered, status: r.status, durationMs: r.durationMs });
  return true;
}

function mainLoop() {
  var consecutiveFailures = 0;
  var pollCount = 0;

  logTag("info", "phone bridge loop starting", {
    bridge: CONFIG.BRIDGE_BASE_URL,
    deviceId: CONFIG.DEVICE_ID,
    pollIntervalMs: CONFIG.POLL_INTERVAL_MS
  });

  while (true) {
    var cycleOk = true;

    // -- 1) 拉取任务（每次轮询都带 deviceId）
    var next = httpCallWithRetry("GET", "/api/tasks/next?deviceId=" + encodeURIComponent(CONFIG.DEVICE_ID), null);
    var task = null;
    if (next.ok) {
      var parsed = parseJsonSafe(next.bodyText);
      if (parsed === null) {
        logTag("error", "tasks/next body is not valid JSON", { status: next.status, body: String(next.bodyText).substring(0, CONFIG.LOG_BODY_PREVIEW_MAX) });
        cycleOk = false;
      } else if (parsed.task !== null && parsed.task !== undefined) {
        task = parsed.task;
      }
    } else {
      cycleOk = false;
    }

    // -- 2) 执行并回传（仅当拿到任务且未曾回传过）
    if (task !== null) {
      if (!alreadyReported(task.taskId)) {
        logTag("info", "task received", { taskId: task.taskId, action: task.action, timeoutMs: task.timeoutMs });
        var outcome = executeTask(task);
        // VERIFY#4: 结果回传（POST JSON body）。
        var rr = httpCallWithRetry("POST", "/api/tasks/" + encodeURIComponent(outcome.taskId) + "/result", outcome);
        if (rr.ok) {
          var rp = parseJsonSafe(rr.bodyText);
          logTag("info", "task result accepted", {
            taskId: outcome.taskId,
            duplicate: rp ? rp.duplicate : null,
            status: rr.status,
            durationMs: outcome.durationMs
          });
          markReported(outcome.taskId);
        } else {
          // 回传失败：不回滚“已执行”的事实；下一轮循环不重复执行（任务状态在 PC 端
          // 已不在 pending），仅记日志。PC 端会按超时把任务标记为 timed_out。
          logTag("error", "task result post failed; task will time out on PC side", { taskId: outcome.taskId, status: rr.status });
          cycleOk = false;
        }
      } else {
        logTag("warn", "task already reported, skipping execution", { taskId: task.taskId });
      }
    }

    // -- 3) 心跳（每 N 次轮询一次；心跳失败也算本周期失败）
    pollCount += 1;
    if (pollCount % CONFIG.HEARTBEAT_EVERY_N_POLLS === 0) {
      var hb = httpCallWithRetry("POST", "/api/devices/heartbeat", { deviceId: CONFIG.DEVICE_ID });
      if (!hb.ok) {
        cycleOk = false;
      }
    }

    // -- 4) 连续失败统计（不允许无限重试：达到上限即停止脚本）
    if (cycleOk) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures += 1;
      logTag("warn", "cycle failed", { consecutiveFailures: consecutiveFailures, max: CONFIG.MAX_CONSECUTIVE_FAILURES });
      if (consecutiveFailures >= CONFIG.MAX_CONSECUTIVE_FAILURES) {
        logTag("error", "too many consecutive failures; stopping phone bridge loop. Check the network and re-run the script.");
        return;
      }
    }

    sleep(CONFIG.POLL_INTERVAL_MS);
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

(function main() {
  logTag("info", "using built-in CONFIG");

  if (CONFIG.BRIDGE_BASE_URL.indexOf("<") !== -1) {
    logTag("error", "BRIDGE_BASE_URL not configured (still the placeholder). Edit CONFIG in phone-runtime/bridge.js first.");
    return;
  }

  if (!tryRegister()) {
    logTag("error", "registration failed; script stopped. Check the PC service and network, then re-run.");
    return;
  }

  mainLoop();
})();