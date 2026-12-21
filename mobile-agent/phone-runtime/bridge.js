/**
 * phone-runtime/bridge.js — Auto.js 6 手机端 HTTP 通信（子任务 02 + 04）
 *
 * 角色：手机端轮询器（poller）。
 *  - 启动时向电脑端注册设备（/api/devices/register）。
 *  - 定期拉取待执行任务（/api/tasks/next?deviceId=...），解析 JSON。
 *  - 执行动作（测试动作 echo/sleep/device_info + 子任务 03 的 12 个真实动作，
 *    经 dispatcher.js 执行），把结果 POST 回电脑（/api/tasks/<taskId>/result）。
 *  - 每个轮询周期附带一次心跳（/api/devices/heartbeat）。
 *  - 网络失败时有限次重试（带退避）；连续失败达到上限后停止脚本，
 *    不做无限重试；断网恢复后重新运行本脚本即可恢复通信。
 *
 * 子任务 04 新增（“至少一次投递 + 幂等 + 断线重连”）：
 *  - 领取任务后先 POST /api/tasks/<taskId>/started（assigned -> running 确认；
 *    PC 端即使丢失该确认也能在收到 result 时自行 promoted，见 store.recordTaskResult）。
 *  - 把“已执行 + 已回传”的 taskId 与结果缓存持久化到脚本目录
 *    （RESULT_CACHE_FILE）。Auto.js 6 的 files.write/read 未在本构建实机核验，
 *    因此全部走 typeof 防御式探测 + 内存回退（memory fallback）：
 *      - 可用：重启/断线重连后仍能看到“这个任务我已经做完并回传了”；
 *      - 不可用：退回子任务 02 的内存白名单，行为不变，且如实标注。
 *  - 收到 PC 的“重投递”（delivery.attempts > 1 / redelivery）时：
 *      - 有缓存结果 -> 直接重发缓存结果（幂等，绝不重复执行副作用动作）；
 *      - 无缓存结果 -> 说明上次执行到一半就断了，此时才重新执行一次并缓存。
 *  - delivery.cancelRequested=true 时跳过执行（软取消：PC 已通过重投递把
 *    取消标志带给手机；手机侧停止本轮执行，PC 端 force 才会真正落 cancelled）。
 *
 * 运行方式：在 Auto.js 6 中运行本脚本（普通非 UI 脚本）。运行前填写 CONFIG。
 * 注意：本文件使用 Auto.js 6 全局（httpClient / device / log / files / JSON /
 * Date / sleep）。带 VERIFY 注释的调用点需按 docs 实机核验后方可视为已支持。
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
  // 子任务 04：持久化结果缓存文件名（放在 Auto.js 脚本工作目录；相对文件名
  // 不建子目录，沿用子任务 03 已实机验证的保存策略）。
  RESULT_CACHE_FILE: "ma-result-cache.json",
  RESULT_CACHE_KEEP: 64,     // 持久化缓存最多保留多少条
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
 * Auto.js 6 的 httpClient 返回 Promise，这里用 sleep 轮询等它 settle，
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
// 子任务 04：持久化“已执行 + 已回传”结果缓存（断线重连 / 重启后仍幂等）
//
// Auto.js 6 的 files.write / files.read 在本构建尚未实机核验，因此全部走
// typeof 防御式探测：
//   - 两个 API 都在且可读回 -> 用磁盘持久化（跨重启/重连保留）；
//   - 任一缺失 -> 退回内存 Map（子任务 02 的 reportedTaskIds 行为），
//     并在日志里如实标注 persistence="memory-fallback"。
// 无论哪种模式，都保留最近 N 条。
// ---------------------------------------------------------------------------
var resultCache = {};            // taskId -> 结果 payload（内存常驻地）
var persistenceMode = "unknown"; // "disk" | "memory-fallback" | "unknown"

function cacheGet(taskId) {
  return resultCache[taskId] || null;
}

function cacheSet(taskId, payload) {
  resultCache[taskId] = payload;
  // 保留最近 N 条（按插入顺序，旧键靠后淘汰）
  var keys = Object.keys(resultCache);
  if (keys.length > CONFIG.RESULT_CACHE_KEEP) {
    for (var i = 0; i < keys.length - CONFIG.RESULT_CACHE_KEEP; i++) {
      delete resultCache[keys[i]];
    }
  }
}

function loadCacheFromDisk() {
  var path = CONFIG.RESULT_CACHE_FILE;
  var filesOk =
    typeof files !== "undefined" && files !== null &&
    typeof files.read === "function" &&
    typeof files.exists === "function";
  if (!filesOk) {
    persistenceMode = "memory-fallback";
    logTag("warn", "result cache persistence unavailable (files.read/exists missing); using memory fallback", { path: path });
    return;
  }
  try {
    if (!files.exists(path)) {
      persistenceMode = "disk";
      return;
    }
    var raw = files.read(path);
    var parsed = parseJsonSafe(typeof raw === "string" ? raw : String(raw));
    if (parsed && parsed.tasks && typeof parsed.tasks === "object") {
      var n = 0;
      for (var id in parsed.tasks) {
        if (Object.prototype.hasOwnProperty.call(parsed.tasks, id)) {
          resultCache[id] = parsed.tasks[id];
          n += 1;
        }
      }
      logTag("info", "result cache loaded", { path: path, entries: n, mode: "disk" });
      persistenceMode = "disk";
    } else {
      // 文件存在但不是预期结构：不覆盖、不报错，退回内存（保留已有内存条目）
      persistenceMode = "memory-fallback";
      logTag("warn", "result cache unreadable/malformed; using memory fallback", { path: path });
    }
  } catch (e) {
    persistenceMode = "memory-fallback";
    logTag("warn", "result cache load failed; using memory fallback", { path: path, error: String(e && e.message ? e.message : e) });
  }
}

function saveCacheToDisk() {
  if (persistenceMode !== "disk") return; // 只在确认可用磁盘模式时写
  var path = CONFIG.RESULT_CACHE_FILE;
  var filesOk =
    typeof files !== "undefined" && files !== null &&
    typeof files.write === "function" &&
    typeof files.createWithDirs === "function";
  if (!filesOk) {
    // 读时判定 disk，但写 API 缺失：降级标注（不清空内存缓存）
    persistenceMode = "memory-fallback";
    logTag("warn", "files.write unavailable; result cache stays in memory only", { path: path });
    return;
  }
  try {
    var blob = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), tasks: resultCache });
    var w = files.write(path, blob);
    if (w === false) {
      logTag("warn", "result cache write returned false; keeping memory copy", { path: path });
    }
  } catch (e) {
    logTag("warn", "result cache save failed; keeping memory copy", { path: path, error: String(e && e.message ? e.message : e) });
  }
}

// ---------------------------------------------------------------------------
// 任务执行（本子任务实现测试动作 + 子任务 03 的 12 个真实动作）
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
      // VERIFY#3: 探测 Auto.js 6 真实可用的设备/屏幕字段（子任务 02 结论保留）。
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

/** 子任务 04：向 PC 确认开始执行（assigned -> running）。失败不致命，PC 会在 result 时兜底。 */
function postStarted(taskId) {
  var r = httpCallWithRetry("POST", "/api/tasks/" + encodeURIComponent(taskId) + "/started", {
    taskId: taskId,
    startedAt: new Date().toISOString()
  }, false); // needSuccess=false：/started 丢失不影响正确性
  if (r.ok) {
    logTag("info", "task start acked", { taskId: taskId, status: r.status });
  } else {
    logTag("warn", "task start ack failed (non-fatal; PC will promote on result)", { taskId: taskId, status: r.status });
  }
  return r.ok;
}

/**
 * 处理一次“拿到任务”的事件（新投递或重投递）。
 * @returns {boolean} 本周期是否算成功（用于连续失败统计）
 */
function handleTask(task, delivery) {
  var taskId = task.taskId;
  var redelivered = delivery ? delivery.redelivery === true : (Number(task.attempts || 1) > 1);

  // 幂等：如果这个 taskId 已经有缓存结果（含磁盘持久化），绝不重复执行副作用
  // 动作，直接重发缓存结果即可。
  var cached = cacheGet(taskId);
  if (cached) {
    logTag("info", "task already executed+cached; re-sending cached result (idempotent)", { taskId: taskId, redelivered: redelivered, attempts: task.attempts || 1, persistence: persistenceMode });
    var rr = httpCallWithRetry("POST", "/api/tasks/" + encodeURIComponent(taskId) + "/result", cached);
    if (rr.ok) {
      var rp = parseJsonSafe(rr.bodyText);
      logTag("info", "cached result re-sent", { taskId: taskId, duplicate: rp ? rp.duplicate : null, status: rr.status });
      return true;
    }
    // 已执行且结果已缓存的重发失败：副作用已发生、结果安全，不因回传失败累计"连续失败"
    // 而停掉轮询循环（dd8329bf 教训：大结果回传 413 → 5 次循环退出 → 手机掉线）。
    // 本次算成功，等待下次投递/网络恢复再重发。
    logTag("warn", "cached result re-send failed; side effect applied + result cached, staying online; will retry on next delivery", { taskId: taskId, status: rr.status });
    return true;
  }

  // 软取消：PC 通过重投递把 cancelRequested 带给手机 -> 停止执行本轮动作。
  if (task.cancelRequested === true) {
    logTag("warn", "task cancel requested; skipping execution", { taskId: taskId, redelivered: redelivered });
    return true;
  }

  // 首次执行（或“上次执行到一半断了、无缓存”的重投递）：确认开始 -> 执行 -> 缓存 -> 回传。
  postStarted(taskId);
  logTag("info", "executing task", { taskId: taskId, action: task.action, redelivered: redelivered, attempts: task.attempts || 1 });
  var outcome = executeTask(task);
  cacheSet(taskId, outcome);      // 先落内存缓存（跨重投递幂等）
  saveCacheToDisk();             // 再尽力持久化（文件 API 可用时）
  var res = httpCallWithRetry("POST", "/api/tasks/" + encodeURIComponent(outcome.taskId) + "/result", outcome);
  if (res.ok) {
    var resp = parseJsonSafe(res.bodyText);
    logTag("info", "task result accepted", {
      taskId: outcome.taskId,
      duplicate: resp ? resp.duplicate : null,
      status: res.status,
      durationMs: outcome.durationMs,
      persistence: persistenceMode
    });
    return true;
  }
  // 回传失败：不回滚“已执行”事实；已缓存，重投递时会重发缓存结果。PC 端按超时处理。
  // 回传失败：副作用已发生且结果已缓存（上方 cacheSet + saveCacheToDisk）。不因回传失败累计
  // "连续失败"而停轮询（dd8329bf 教训：大结果回传 413 → 循环退出 → 手机掉线）：本次算成功，
  // 等待下次投递/网络恢复再重发缓存结果。
  logTag("warn", "task result post failed; side effect applied + result cached, staying online; will re-send cached result on next delivery", { taskId: outcome.taskId, status: res.status });
  return true;
}

function mainLoop() {
  var consecutiveFailures = 0;
  var pollCount = 0;

  logTag("info", "phone bridge loop starting", {
    bridge: CONFIG.BRIDGE_BASE_URL,
    deviceId: CONFIG.DEVICE_ID,
    pollIntervalMs: CONFIG.POLL_INTERVAL_MS,
    cachePersistence: persistenceMode
  });

  while (true) {
    var cycleOk = true;

    // -- 1) 拉取任务（每次轮询都带 deviceId；PC 端做“至少一次”重投递）
    var next = httpCallWithRetry("GET", "/api/tasks/next?deviceId=" + encodeURIComponent(CONFIG.DEVICE_ID), null);
    var task = null;
    var delivery = null;
    if (next.ok) {
      var parsed = parseJsonSafe(next.bodyText);
      if (parsed === null) {
        logTag("error", "tasks/next body is not valid JSON", { status: next.status, body: String(next.bodyText).substring(0, CONFIG.LOG_BODY_PREVIEW_MAX) });
        cycleOk = false;
      } else {
        if (parsed.task !== null && parsed.task !== undefined) {
          task = parsed.task;
        }
        delivery = parsed.delivery !== null && parsed.delivery !== undefined ? parsed.delivery : null;
      }
    } else {
      cycleOk = false;
    }

    // -- 2) 处理任务（新投递/重投递，幂等 + 缓存 + 取消）
    if (task !== null) {
      cycleOk = handleTask(task, delivery) && cycleOk;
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

  // 子任务 04：启动时加载持久化结果缓存（可用磁盘则 disk，否则 memory-fallback）。
  loadCacheFromDisk();

  if (!tryRegister()) {
    logTag("error", "registration failed; script stopped. Check the PC service and network, then re-run.");
    return;
  }

  mainLoop();
})();


