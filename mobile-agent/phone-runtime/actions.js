/**
 * phone-runtime/actions.js — Auto.js 6 手机执行器动作实现（子任务 03）。
 *
 * 12 个标准动作，统一返回 { success, action, data, error }：
 *   get_device_info / get_screenshot / get_ui_tree / click / click_control /
 *   long_press / swipe / input_text / back / launch_app / wait / get_app_state
 *
 * 设计约束（子任务书 03 / 总体任务书 §10）：
 *  - 不假定任何 Auto.js API 一定存在：每个原生调用都做 typeof/真值 探测，
 *    实际命中的候选写进结果（method / 各 available 标记），实机 VERIFY 通过前
 *    一律只算“候选”（见 docs/03-phone-actions-test.md 的 VERIFY 表）。
 *  - 参数先校验；坐标必须为 0..20000 内的整数；若 get_ui_tree 记录过屏幕
 *    尺寸，坐标还要落在屏幕内（子任务 02 VERIFY#3 结论：本环境 screen 全局
 *    与 device 屏幕字段不可用，屏幕尺寸由控件树根节点 bounds 兜底）。
 *  - 截图必须落盘并读回验证；控件树获取失败必须返回明确错误。
 *  - 本文件在 Auto.js 6 脚本环境运行；单元测试（tests/phone-actions.test.ts）
 *    用 Node 假全局桩覆盖。所有全局经 typeof 探测，桩缺失不影响加载。
 */

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/** 屏幕尺寸缓存：get_ui_tree 成功后写入，供坐标边界检查。 */
var screenBounds = null; // { width, height, source }

var COORD_MIN = 0;
var COORD_MAX = 20000;

function asCoordInt(v) {
  var n = Number(v);
  if (!Number.isFinite(n)) return null;
  n = Math.round(n);
  if (n < COORD_MIN || n > COORD_MAX) return null;
  return n;
}

/**
 * 校验 { xKey, yKey } 两个坐标。返回 { ok, x, y, verified, warning } 或
 * { ok:false, error }。verified=true 表示经过了记录的屏幕边界检查。
 */
function checkCoord(params, xKey, yKey) {
  var x = asCoordInt(params[xKey]);
  var y = asCoordInt(params[yKey]);
  if (x === null || y === null) {
    return {
      ok: false,
      error: "invalid_" + xKey + "_or_" + yKey + ": expected integer 0.." + COORD_MAX + ", got " + JSON.stringify({ x: params[xKey], y: params[yKey] })
    };
  }
  if (screenBounds) {
    if (x >= screenBounds.width || y >= screenBounds.height) {
      return {
        ok: false,
        error: "coordinate_out_of_screen: (" + x + "," + y + ") outside recorded screen " + screenBounds.width + "x" + screenBounds.height + " (source=" + screenBounds.source + ")"
      };
    }
  }
  return {
    ok: true, x: x, y: y, verified: Boolean(screenBounds),
    warning: screenBounds ? null : "coordinatesUnverified: no screen size recorded yet; only the 0.." + COORD_MAX + " cap was enforced"
  };
}

function recordScreenSize(width, height, source) {
  var w = Number(width);
  var h = Number(height);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 320 && h >= 320 && w <= COORD_MAX && h <= COORD_MAX) {
    screenBounds = { width: w, height: h, source: source };
    return true;
  }
  return false;
}

/** 当前屏幕尺寸：记录值 > device 字段 > screen 全局 > null。 */
function getScreenSize() {
  if (screenBounds) return { width: screenBounds.width, height: screenBounds.height, source: screenBounds.source };
  try {
    if (typeof device !== "undefined" && device !== null) {
      if (recordScreenSize(device.screenWidth, device.screenHeight, "device.screenWidth/screenHeight")) {
        return { width: screenBounds.width, height: screenBounds.height, source: "device" };
      }
    }
  } catch (e) { /* 探测失败继续下一来源 */ }
  try {
    if (typeof screen !== "undefined" && screen !== null) {
      if (recordScreenSize(screen.width, screen.height, "screen.width/height")) {
        return { width: screenBounds.width, height: screenBounds.height, source: "screen globals" };
      }
    }
  } catch (e) { /* 探测失败保持 null */ }
  return null;
}

/** 分片等待（尊重 dispatcher 的 deadlineMs），deadline 内返回 true。 */
function sleepFor(ms, deadlineMs) {
  var total = Math.max(0, ms);
  while (total > 0) {
    var wait = Math.min(250, total);
    if (deadlineMs && Date.now() + wait > deadlineMs) {
      throw new Error("action deadline exceeded");
    }
    sleep(wait);
    total -= wait;
  }
  return true;
}

function errMsg(e) {
  return (e && e.message) ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// 1. 获取设备信息（子任务 02 VERIFY#3 结论之上逐项探测并标注 available）
// ---------------------------------------------------------------------------
function actionGetDeviceInfo(params, deadlineMs) {
  if (params !== null && typeof params !== "object") {
    return { success: false, action: "get_device_info", data: null, error: "invalid_params: expected object" };
  }
  var info = {};
  var available = {};
  try {
    if (typeof device !== "undefined" && device !== null) {
      var keys = ["model", "brand", "manufacturer", "sdkInt", "screenWidth", "screenHeight"];
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = device[k];
        if (v !== undefined && v !== null) info[k] = v;
        available[k] = v !== undefined && v !== null;
      }
    } else {
      available.device = false;
    }
  } catch (e) {
    info.deviceError = errMsg(e);
  }
  if (info.screenWidth !== undefined && info.screenHeight !== undefined) {
    recordScreenSize(info.screenWidth, info.screenHeight, "device fields");
  }
  var size = getScreenSize();
  info.screen = size;
  info.available = available;
  info.probeNote = "device 顶层字段逐项探测；屏幕尺寸以 get_ui_tree 根节点为准（VERIFY#3）";
  return { success: true, action: "get_device_info", data: info, error: null };
}

// ---------------------------------------------------------------------------
// 2. 获取屏幕截图：捕获 -> 落盘 -> 读回验证（文件不进 HTTP，控制包体）
// ---------------------------------------------------------------------------
function actionGetScreenshot(params, deadlineMs) {
  var action = "get_screenshot";
  if (params !== null && typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  // 目录解析（VERIFY#7 实机修复）：
  //  - 不指定 saveDir：存到 Auto.js 脚本自己的工作目录（相对文件名，不建子目录，
  //    该目录必然存在且 Auto.js 必然有权限——上一轮 ENOTDIR 的根因就是默认去建
  //    不存在的 "screenshots/" 子目录）。
  //  - 指定 saveDir：先 createWithDirs 再校验（isDir/exists）；校验不过自动
  //    回退工作目录并如实标注，不带着坏路径继续保存。
  var saveDirRaw = params.saveDir !== undefined && params.saveDir !== null && String(params.saveDir) !== "" ? String(params.saveDir) : "";
  var fileName = String(params.fileName || "ma-" + new Date().toISOString().replace(/[:.]/g, "-") + ".png");
  var dir = saveDirRaw;
  var dirNote = null;
  if (saveDirRaw !== "") {
    var dirReady = false;
    try {
      if (typeof files !== "undefined" && files !== null && typeof files.createWithDirs === "function") {
        var cr = files.createWithDirs(saveDirRaw);
        dirReady = cr !== false;
      } else {
        dirReady = true; // 没有创建 API 时，交给下面的存在性校验
      }
      if (dirReady && typeof files !== "undefined" && files !== null) {
        if (typeof files.isDir === "function") dirReady = files.isDir(saveDirRaw);
        else if (typeof files.exists === "function") dirReady = files.exists(saveDirRaw);
      }
    } catch (e) {
      dirReady = false;
    }
    if (!dirReady) {
      dir = "";
      dirNote = "saveDir '" + saveDirRaw + "' not usable after createWithDirs/isDir check (ENOTDIR risk); fell back to script working dir";
    }
  }
  var target = (dir !== "" ? dir + "/" : "") + fileName;
  var data = {
    path: target, verified: false, sizeBytes: null,
    captureMethod: null, saveMethod: null,
    saveDir: dir, saveDirNote: dirNote
  };
  var img = null;
  try {
    if (typeof images !== "undefined" && images !== null && typeof images.captureScreen === "function") {
      img = images.captureScreen();
      data.captureMethod = "images.captureScreen()";
    } else if (typeof captureScreen === "function") {
      img = captureScreen();
      data.captureMethod = "global captureScreen()";
    }
  } catch (e) {
    return { success: false, action: action, data: null, error: "screenshot_capture_failed: " + errMsg(e) + " (VERIFY#6)" };
  }
  if (img === null || img === undefined) {
    return { success: false, action: action, data: null, error: "screenshot_capture_failed: no available capture API (VERIFY#6: images.captureScreen / global captureScreen 均不可用或返回空)" };
  }
  if (img.width !== undefined) data.width = img.width;
  if (img.height !== undefined) data.height = img.height;
  try {
    var saved = false;
    if (typeof img.save === "function") {
      var okSave = img.save(target);
      data.saveMethod = "Image.save()";
      saved = okSave !== false;
      if (!saved) data.saveNote = "Image.save() returned false";
    } else if (typeof images !== "undefined" && images !== null) {
      if (typeof images.toFile === "function") {
        var p1 = images.toFile(img, saveDir, fileName, "png");
        if (typeof p1 === "string" && p1 !== "") data.path = p1;
        data.saveMethod = "images.toFile()";
        saved = true;
      } else if (typeof images.saveAs === "function") {
        var p2 = images.saveAs(img, target);
        if (typeof p2 === "string" && p2 !== "") data.path = p2;
        data.saveMethod = "images.saveAs()";
        saved = true;
      } else if (typeof images.save === "function") {
        var p3 = images.save(img, target);
        data.saveMethod = "images.save()";
        saved = p3 !== false && p3 !== null && p3 !== undefined;
      }
    }
    if (!data.saveMethod) {
      // 实机诊断（VERIFY#7）：把本构建上 image 对象与 images/files 命名空间
      // 真实存在的方法名带回来，下一轮据此选定保存链路，不再靠猜测。
      var probe = { imageMethods: [], imagesNamespace: [], filesNamespace: [] };
      var namesOf = function (obj, arr) {
        if (obj === null || obj === undefined) return;
        for (var mk in obj) {
          if (Object.prototype.toString.call(obj[mk]) === "[object Function]") arr.push(mk);
        }
      };
      namesOf(img, probe.imageMethods);
      namesOf(typeof images !== "undefined" ? images : null, probe.imagesNamespace);
      namesOf(typeof files !== "undefined" ? files : null, probe.filesNamespace);
      data.apiProbe = probe;
      return { success: false, action: action, data: data, error: "screenshot_save_failed: captured image but no known save API available (VERIFY#7); see data.apiProbe for the method names actually present on this build" };
    }
  } catch (e) {
    return { success: false, action: action, data: data, error: "screenshot_save_failed: " + errMsg(e) + " (VERIFY#7)" };
  }
  // 读回验证（任务书：截图必须能够实际读取）
  try {
    if (typeof files !== "undefined" && files !== null) {
      if (typeof files.exists === "function" && files.exists(data.path) === false) {
        return { success: false, action: action, data: data, error: "screenshot_verify_failed: save API reported ok but files.exists(path) is false" };
      }
      // 优先 files.size()（只取文件大小，不加载整个文件）；缺失时退回 files.read
      if (typeof files.size === "function") {
        var sz = files.size(data.path);
        if (typeof sz === "number") data.sizeBytes = sz;
      }
      if (data.sizeBytes === null && typeof files.read === "function") {
        var rd = files.read(data.path);
        if (typeof rd === "string") {
          data.sizeBytes = rd.length;
        } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(rd)) {
          data.sizeBytes = rd.length;
        } else if (typeof rd === "number") {
          data.sizeBytes = rd;
        }
      }
      data.verified = data.sizeBytes !== null && data.sizeBytes > 0;
      if (!data.verified) data.verifyNote = "file read back empty or unreadable";
    } else {
      data.verified = false;
      data.verifyNote = "files API unavailable; file was not re-read, path left unverified";
    }
  } catch (e) {
    data.verified = false;
    data.verifyNote = "readback failed: " + errMsg(e);
  }
  if (!data.verified) {
    return { success: false, action: action, data: data, error: "screenshot_verify_failed: saved file could not be re-read (path=" + data.path + "; " + (data.verifyNote || "unknown reason") + ")" };
  }
  return { success: true, action: action, data: data, error: null };
}

// ---------------------------------------------------------------------------
// 3. 获取无障碍控件树（VERIFY#8 auto.dumpNodeHierarchy / VERIFY#9 手工遍历）
// ---------------------------------------------------------------------------
function nodeInfo(n) {
  var o = {};
  try {
    if (n === null || n === undefined) return o;
    // 各 Auto.js 构建的 UiObject 方法名不一致（getClassName/className、getText/text、
    // getContentDescription/getDescription、getBounds/bounds ...）：候选集逐个探测，命中即用。
    var firstFn = function (names) {
      for (var i = 0; i < names.length; i++) {
        var f = n[names[i]];
        if (typeof f === "function") {
          try {
            var v = f.call(n);
            if (v !== undefined && v !== null) return v;
          } catch (e) {
            continue;
          }
        }
      }
      return undefined;
    };
    var firstProp = function (names) {
      for (var i = 0; i < names.length; i++) {
        var pv = n[names[i]];
        if (pv !== undefined && pv !== null) return pv;
      }
      return undefined;
    };
    var cls = firstFn(["getClassName", "className"]);
    if (cls === undefined) cls = firstProp(["class", "className"]);
    if (cls !== undefined) o.class = String(cls);
    var tx = firstFn(["getText", "text"]);
    if (tx !== undefined) o.text = String(tx);
    var ds = firstFn(["getContentDescription", "getDescribe", "getDescription"]);
    if (ds === undefined) ds = firstProp(["describe", "description"]);
    if (ds !== undefined && String(ds) !== "") o.desc = String(ds);
    var vi = firstFn(["getVisibleToUser", "isVisibleToUser"]);
    if (vi !== undefined) o.visible = Boolean(vi);
    var en = firstFn(["getEnabled", "isEnabled"]);
    if (en !== undefined) o.enabled = Boolean(en);
    var pk = firstFn(["getPackageName", "packageName"]);
    if (pk !== undefined) o.package = String(pk);
    var bd = firstFn(["getBounds", "bounds"]);
    if (bd === undefined) bd = firstProp(["bounds"]);
    if (bd !== undefined && bd !== null) {
      o.bounds = (typeof bd === "object" && bd.left !== undefined)
        ? { left: bd.left, top: bd.top, right: bd.right, bottom: bd.bottom }
        : (Array.isArray(bd) ? bd : null);
    }
  } catch (e) {
    o.nodeError = errMsg(e);
  }
  return o;
}

function centerOfBounds(b) {
  if (b === null || b === undefined) return null;
  if (typeof b === "object" && b.left !== undefined) {
    return { x: Math.floor((b.left + b.right) / 2), y: Math.floor((b.top + b.bottom) / 2) };
  }
  if (Array.isArray(b) && b.length >= 4) {
    return { x: Math.floor((b[0] + b[2]) / 2), y: Math.floor((b[1] + b[3]) / 2) };
  }
  return null;
}

/** 从 UiObject 读中心点：bounds 经各候选方法/属性探测（同 nodeInfo）。 */
function centerOf(n) {
  if (n === null || n === undefined) return null;
  var bd = null;
  try {
    if (typeof n.getBounds === "function") bd = n.getBounds();
    if (bd === null || bd === undefined) {
      if (typeof n.bounds === "function") bd = n.bounds();
      else bd = n.bounds;
    }
  } catch (e) {
    return null;
  }
  return centerOfBounds(bd);
}

/** DFS 遍历（VERIFY#9 候选），带节点上限与 deadline。 */
function walkTree(rootNode, limit, deadlineMs, out) {
  var stack = [{ n: rootNode, depth: 0 }];
  while (stack.length > 0) {
    if (deadlineMs && Date.now() > deadlineMs) {
      out.truncated = true;
      out.truncatedReason = "deadline";
      break;
    }
    var item = stack.pop();
    if (out.nodes.length >= limit) {
      out.truncated = true;
      out.truncatedReason = "node_limit(" + limit + ")";
      break;
    }
    var info = nodeInfo(item.n);
    info.depth = item.depth;
    out.nodes.push(info);
    // 子节点遍历：Auto.js UiObject 标准 API 是 getChildCount()+getChild(i)，
    // 部分构建/封装提供 getChildren()/children；三者优先级依次探测。
    var children = null;
    try {
      if (typeof item.n.getChildren === "function") {
        children = item.n.getChildren();
      } else if (typeof item.n.getChildCount === "function" && typeof item.n.getChild === "function") {
        var cc = item.n.getChildCount();
        if (cc > 0) {
          children = [];
          for (var gi = 0; gi < cc; gi++) children.push(item.n.getChild(gi));
        }
      } else if (Array.isArray(item.n.children)) {
        children = item.n.children;
      }
    } catch (e) {
      out.truncated = true;
      out.truncatedReason = "children_read_failed: " + errMsg(e);
      break;
    }
    if (children && children.length > 0) {
      for (var i = children.length - 1; i >= 0; i--) {
        stack.push({ n: children[i], depth: item.depth + 1 });
      }
    }
  }
}

/** 结果字节预算：PC 端 /api/tasks/:id/result 请求体上限 64KiB。800 节点结果可达 ~88KB，
 *  回传 413 会反复失败（2026-12-19 dd8329bf：手机 result POST 反复失败，连续失败拖垮
 *  bridge 轮询循环导致掉线）。超预算时从尾部裁节点并如实标注 truncated。 */
var UI_TREE_NODE_BUDGET_BYTES = 48000;

function actionGetUiTree(params, deadlineMs) {
  var action = "get_ui_tree";
  if (params !== null && typeof params !== "object") params = {};
  var limit = Number(params.maxNodes);
  if (!Number.isFinite(limit) || limit < 1) limit = 800;
  limit = Math.min(Math.floor(limit), 3000);
  var result = {
    method: null, root: null, nodeCount: 0, truncated: false,
    truncatedReason: null, screenSize: null, nodes: []
  };
  var gotRoot = false;
  // 候选 1：auto.dumpNodeHierarchy（VERIFY#8）
  if (typeof auto !== "undefined" && auto !== null) {
    try {
      if (typeof auto.waitFor === "function") auto.waitFor();
      if (typeof auto.dumpNodeHierarchy === "function") {
        var d = auto.dumpNodeHierarchy();
        var data = d ? d.data : null;
        if (data && data.root) {
          gotRoot = true;
          result.method = "auto.dumpNodeHierarchy()";
          walkTree(data.root, limit, deadlineMs, result);
          result.root = result.nodes[0] || null;
        } else {
          result.truncated = true;
          result.truncatedReason = "dumpNodeHierarchy returned no data.root";
        }
      }
    } catch (e) {
      result.truncated = true;
      result.truncatedReason = "dumpNodeHierarchy failed: " + errMsg(e);
    }
  }
  // 候选 2：手工遍历（VERIFY#9）
  if (!gotRoot && result.nodes.length === 0) {
    result.method = "auto manual walk (getChild)";
    var rootNode = null;
    if (typeof auto !== "undefined" && auto !== null) {
      try {
        if (typeof auto.getRootInActiveWindow === "function") {
          rootNode = auto.getRootInActiveWindow();
        } else if (auto.root !== null && auto.root !== undefined) {
          rootNode = auto.root;
        }
      } catch (e) {
        rootNode = null;
      }
    }
    if (rootNode === null || rootNode === undefined) {
      return { success: false, action: action, data: result, error: "ui_tree_unavailable: no accessible root node; check that the accessibility service is running (VERIFY#8/#9)" };
    }
    walkTree(rootNode, limit, deadlineMs, result);
    result.root = result.nodes[0] || null;
  }
  result.nodeCount = result.nodes.length;
  if (result.nodeCount === 0) {
    return { success: false, action: action, data: result, error: "ui_tree_failed: zero nodes retrieved from both dumpNodeHierarchy and manual walk (VERIFY#8/#9); " + (result.truncatedReason || "unknown reason") };
  }
  // 屏幕尺寸记录（子任务 02 遗留项的兜底路径）：优先根节点 bounds；
  // 根节点（FrameLayout）常无 bounds 时，向下找第一个带 bounds 且合理的节点。
  var rootBounds = result.root ? result.root.bounds : null;
  if (rootBounds && typeof rootBounds === "object") {
    var bw = (typeof rootBounds.right === "number" ? rootBounds.right : 0) - (typeof rootBounds.left === "number" ? rootBounds.left : 0);
    var bh = (typeof rootBounds.bottom === "number" ? rootBounds.bottom : 0) - (typeof rootBounds.top === "number" ? rootBounds.top : 0);
    if (bw >= 320 && bh >= 320) recordScreenSize(bw, bh, "ui_tree root bounds");
  }
  // 根节点（FrameLayout）常无 bounds 时，向下找第一个带完整 bounds 且尺寸合理的节点，
  // 用其宽高（right-left / bottom-top）记录屏幕尺寸（坐标越界检查依赖于此）。
  if (!screenBounds && result.nodes.length > 1) {
    for (var si = 1; si < result.nodes.length; si++) {
      var nb = result.nodes[si].bounds;
      if (nb && typeof nb === "object" && nb.right !== undefined && nb.left !== undefined && nb.bottom !== undefined && nb.top !== undefined) {
        var nw = nb.right - nb.left;
        var nh = nb.bottom - nb.top;
        if (nw >= 320 && nh >= 320) {
          recordScreenSize(nw, nh, "ui_tree node#" + si + " bounds");
          break;
        }
      }
    }
  }
  // 字节预算裁剪：防止节点数组让结果 JSON 超过 PC 端 64KiB 回传上限（dd8329bf 教训）。
  var nodeBudget = UI_TREE_NODE_BUDGET_BYTES;
  var nodesBeforeBudget = result.nodes.length;
  if (nodesBeforeBudget > 2) {
    var probeLen = function (n) { return JSON.stringify(result.nodes.slice(0, n)).length; };
    if (probeLen(2) > nodeBudget) {
      result.nodes = [result.nodes[0]];
      result.truncated = true;
      result.truncatedReason = "byte_budget(" + nodeBudget + "B): even 2 nodes exceed; kept root only";
    } else {
      var loB = 2, hiB = nodesBeforeBudget, bestB = 2;
      while (loB <= hiB) {
        var midB = Math.floor((loB + hiB) / 2);
        if (probeLen(midB) <= nodeBudget) { bestB = midB; loB = midB + 1; } else { hiB = midB - 1; }
      }
      if (bestB < nodesBeforeBudget) {
        result.nodes.length = bestB;
        result.truncated = true;
        result.truncatedReason = "byte_budget(" + nodeBudget + "B): kept " + bestB + " of " + nodesBeforeBudget + " nodes; re-request with a smaller maxNodes for the remaining tail";
      }
    }
  }
  result.nodeCount = result.nodes.length;
  result.screenSize = getScreenSize();
  return { success: true, action: action, data: result, error: null };
}

// ---------------------------------------------------------------------------
// 坐标点击底层（click / long_press / click_control 共用；VERIFY#12 候选链）
// ---------------------------------------------------------------------------
function clickAt(x, y) {
  var method = null;
  try {
    if (typeof auto !== "undefined" && auto !== null && typeof auto.click === "function") {
      auto.click(x, y);
      method = "auto.click()";
    }
  } catch (e) {
    method = null;
  }
  if (method === null) {
    try {
      if (typeof click === "function") {
        click(x, y);
        method = "global click()";
      }
    } catch (e) {
      method = null;
    }
  }
  if (method === null) {
    try {
      if (typeof device !== "undefined" && device !== null && typeof device.click === "function") {
        device.click(x, y);
        method = "device.click()";
      }
    } catch (e) {
      method = null;
    }
  }
  return { method: method, executed: method !== null };
}

// ---------------------------------------------------------------------------
// 4. 点击屏幕坐标
// ---------------------------------------------------------------------------
function actionClick(params, deadlineMs) {
  var action = "click";
  if (params === null || typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var ck = checkCoord(params, "x", "y");
  if (!ck.ok) {
    return { success: false, action: action, data: { x: params.x, y: params.y }, error: ck.error };
  }
  var r = clickAt(ck.x, ck.y);
  if (!r.executed) {
    return { success: false, action: action, data: { x: ck.x, y: ck.y, coordinatesVerified: ck.verified }, error: "click_unavailable: no click API available (VERIFY#12: auto.click / global click / device.click 均不可用)" };
  }
  return { success: true, action: action, data: { x: ck.x, y: ck.y, method: r.method, coordinatesVerified: ck.verified, warning: ck.warning }, error: null };
}

// ---------------------------------------------------------------------------
// 5. 根据控件信息点击（VERIFY#10 selector 链路 / VERIFY#11 auto.d2c 链路）
// ---------------------------------------------------------------------------
function actionClickControl(params, deadlineMs) {
  var action = "click_control";
  if (params === null || typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var c = {
    text: (params.text !== undefined && params.text !== null) ? String(params.text) : null,
    id: (params.id !== undefined && params.id !== null) ? String(params.id) : null,
    desc: (params.desc !== undefined && params.desc !== null) ? String(params.desc) : null,
    index: Number.isFinite(Number(params.index)) ? Math.floor(Number(params.index)) : 0,
    waitMs: Number(params.waitMs) || 0
  };
  if (!c.text && !c.id && !c.desc) {
    return { success: false, action: action, data: null, error: "invalid_params: need at least one of text / id / desc" };
  }
  if (c.index < 0) c.index = 0;
  if (c.waitMs > 0) {
    try {
      sleepFor(c.waitMs, deadlineMs);
    } catch (e) {
      return { success: false, action: action, data: { control: c }, error: "control_click_timeout: waitMs exceeded deadline (" + errMsg(e) + ")" };
    }
  }
  // 候选 1：Auto.js selector（text / textContains / id / byId / desc / descContains）
  var candidates = [];
  try {
    if (c.text) {
      if (typeof text === "function") candidates.push({ label: "text('" + c.text + "')", sel: text(c.text) });
      if (typeof textContains === "function") candidates.push({ label: "textContains('" + c.text + "')", sel: textContains(c.text) });
    }
    if (c.id) {
      if (typeof id === "function") candidates.push({ label: "id('" + c.id + "')", sel: id(c.id) });
      if (typeof byId === "function") candidates.push({ label: "byId('" + c.id + "')", sel: byId(c.id) });
    }
    if (c.desc) {
      if (typeof desc === "function") candidates.push({ label: "desc('" + c.desc + "')", sel: desc(c.desc) });
      if (typeof descContains === "function") candidates.push({ label: "descContains('" + c.desc + "')", sel: descContains(c.desc) });
    }
  } catch (e) {
    candidates = [];
  }
  var found = false;
  var clickedWith = null;
  var matched = null;
  for (var ci = 0; ci < candidates.length; ci++) {
    try {
      var sel = candidates[ci].sel;
      if (sel === null || sel === undefined) continue;
      // 实机修复：本构建的 selector 上 findOne 未按 (index, timeout) 双参工作，
      // 改用 find(timeout) 取数组再按 index 取；老式 findOne(timeout) 兜底。
      var node = null;
      if (typeof sel.find === "function") {
        var arr = sel.find(3000);
        if (arr && arr.length > c.index) {
          node = arr[c.index];
        }
      }
      if (!node && typeof sel.findOne === "function") {
        node = sel.findOne(3000);
      }
      if (node) {
        var ctr = centerOf(node);
        if (ctr) {
          var cc = checkCoord({ x: ctr.x, y: ctr.y }, "x", "y");
          if (!cc.ok) {
            return { success: false, action: action, data: { control: c, matched: { method: "selector:" + candidates[ci].label } }, error: "control_coordinates_out_of_screen: " + cc.error };
          }
          var r = clickAt(ctr.x, ctr.y);
          if (r.executed) {
            clickedWith = "selector:" + candidates[ci].label + " -> " + r.method;
            matched = { method: "selector", info: nodeInfo(node), center: ctr };
            found = true;
            break;
          }
        } else if (typeof node.click === "function") {
          node.click();
          clickedWith = "selector:" + candidates[ci].label + " -> node.click()";
          matched = { method: "selector", info: nodeInfo(node) };
          found = true;
          break;
        }
      }
    } catch (e) {
      continue;
    }
  }
  // 候选 2：auto.d2c（VERIFY#11）
  if (!found && c.text && typeof auto !== "undefined" && auto !== null && auto.d2c && typeof auto.d2c.findText === "function") {
    try {
      var f = auto.d2c.findText(c.text);
      if (f && f.length > 0 && typeof auto.d2c.click === "function") {
        var f0 = f[0];
        var fb = f0.bounds;
        if (fb) {
          var fl = Array.isArray(fb) ? fb : [fb.left, fb.top, fb.right, fb.bottom];
          var cx = Math.floor((fl[0] + fl[2]) / 2);
          var cy = Math.floor((fl[1] + fl[3]) / 2);
          var ckc = checkCoord({ x: cx, y: cy }, "x", "y");
          if (!ckc.ok) {
            return { success: false, action: action, data: { control: c }, error: "control_coordinates_out_of_screen: " + ckc.error };
          }
          auto.d2c.click(cx, cy);
          clickedWith = "auto.d2c.findText('" + c.text + "') -> auto.d2c.click()";
          matched = { method: "auto.d2c", info: { text: c.text } };
          found = true;
        }
      }
    } catch (e) { /* 保持未命中 */ }
  }
  if (!found) {
    // 实机诊断（VERIFY#10/#11）：带回本构建真实存在的选择器全局/方法名，
    // 下一轮据此改候选链，不再靠猜测。
    var avail = { selectorGlobals: [], autoMembers: [] };
    // 字面 typeof 逐个探测（Rhino/Node 通吃，未声明全局返回 "undefined" 不抛错）。
    // 本构建实机发现：selector 构造函数（text/id/desc...）可能不是全局，
    // 而是模块成员（auto.text 等）；这里把两边真实存在的名都带回来。
    if (typeof text === "function") avail.selectorGlobals.push("text");
    if (typeof textContains === "function") avail.selectorGlobals.push("textContains");
    if (typeof textMatches === "function") avail.selectorGlobals.push("textMatches");
    if (typeof id === "function") avail.selectorGlobals.push("id");
    if (typeof byId === "function") avail.selectorGlobals.push("byId");
    if (typeof desc === "function") avail.selectorGlobals.push("desc");
    if (typeof descContains === "function") avail.selectorGlobals.push("descContains");
    if (typeof descMatches === "function") avail.selectorGlobals.push("descMatches");
    if (typeof className === "function") avail.selectorGlobals.push("className");
    if (typeof widget === "function") avail.selectorGlobals.push("widget");
    if (typeof tag === "function") avail.selectorGlobals.push("tag");
    if (typeof xpath === "function") avail.selectorGlobals.push("xpath");
    // Auto.js 6 的 selector 构造函数以模块成员存在：探测候选载体
    var selNames = ["text", "textContains", "textMatches", "id", "byId", "desc", "descContains", "descMatches", "className", "widget", "tag", "xpath", "findOne", "find", "waitFor"];
    var carriers = [];
    if (typeof auto !== "undefined" && auto !== null) carriers.push({ label: "auto", o: auto });
    if (typeof images !== "undefined" && images !== null && images.auto) carriers.push({ label: "images.auto", o: images.auto });
    for (var cok = 0; cok < carriers.length; cok++) {
      for (var sn2 in carriers[cok].o) {
        if (selNames.indexOf(sn2) !== -1) avail.autoMembers.push(carriers[cok].label + "." + sn2);
      }
      if (typeof carriers[cok].o.find === "function") avail.autoMembers.push(carriers[cok].label + ".find()");
      if (typeof carriers[cok].o.findOne === "function") avail.autoMembers.push(carriers[cok].label + ".findOne()");
      if (typeof carriers[cok].o.waitFor === "function") avail.autoMembers.push(carriers[cok].label + ".waitFor()");
    }
    return {
      success: false, action: action,
      data: { control: c, matched: matched, apiProbe: avail },
      error: "control_not_found: no matching control (text=" + c.text + ", id=" + c.id + ", desc=" + c.desc + "); selector 与 auto.d2c 链路均无命中（VERIFY#10/#11; see data.apiProbe for the selector functions actually present on this build）"
    };
  }
  if (clickedWith === null) {
    return { success: false, action: action, data: { control: c, matched: matched }, error: "control_click_failed: control found but no click path available" };
  }
  return { success: true, action: action, data: { control: c, matched: matched, clickedWith: clickedWith }, error: null };
}

// ---------------------------------------------------------------------------
// 6. 长按（VERIFY#13：auto.longClick / global longClick / swipe 伪长按）
// ---------------------------------------------------------------------------
function actionLongPress(params, deadlineMs) {
  var action = "long_press";
  if (params === null || typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var ck = checkCoord(params, "x", "y");
  if (!ck.ok) {
    return { success: false, action: action, data: { x: params.x, y: params.y }, error: ck.error };
  }
  var durationMs = Number(params.durationMs);
  if (!Number.isFinite(durationMs) || durationMs < 100) durationMs = 800;
  durationMs = Math.min(Math.floor(durationMs), 5000);
  try {
    if (typeof auto !== "undefined" && auto !== null && typeof auto.longClick === "function") {
      auto.longClick(ck.x, ck.y, durationMs);
      return { success: true, action: action, data: { x: ck.x, y: ck.y, durationMs: durationMs, method: "auto.longClick()", coordinatesVerified: ck.verified, warning: ck.warning }, error: null };
    }
  } catch (e) { /* 下一候选 */ }
  try {
    if (typeof longClick === "function") {
      longClick(ck.x, ck.y, durationMs);
      return { success: true, action: action, data: { x: ck.x, y: ck.y, durationMs: durationMs, method: "global longClick()", coordinatesVerified: ck.verified, warning: ck.warning }, error: null };
    }
  } catch (e) { /* 下一候选 */ }
  try {
    if (typeof swipe === "function") {
      var d = Math.max(1, durationMs - 60);
      swipe(ck.x, ck.y, ck.x, ck.y, d);
      return { success: true, action: action, data: { x: ck.x, y: ck.y, durationMs: durationMs, method: "swipe in place (approximate; VERIFY#13 fallback)", coordinatesVerified: ck.verified, warning: ck.warning }, error: null };
    }
  } catch (e) { /* 走统一失败 */ }
  return { success: false, action: action, data: { x: ck.x, y: ck.y, durationMs: durationMs }, error: "long_press_unavailable: no long-press API available (VERIFY#13: auto.longClick / global longClick / swipe 伪长按 均不可用)" };
}

// ---------------------------------------------------------------------------
// 7. 滑动（VERIFY#14）
// ---------------------------------------------------------------------------
function actionSwipe(params, deadlineMs) {
  var action = "swipe";
  if (params === null || typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var p1 = checkCoord(params, "fromX", "fromY");
  if (!p1.ok) return { success: false, action: action, data: null, error: p1.error };
  var p2 = checkCoord(params, "toX", "toY");
  if (!p2.ok) return { success: false, action: action, data: null, error: p2.error };
  var durationMs = Number(params.durationMs);
  if (!Number.isFinite(durationMs) || durationMs < 50) durationMs = 500;
  durationMs = Math.min(Math.floor(durationMs), 30000);
  var steps = Number(params.steps);
  if (Number.isFinite(steps) && steps > 0) steps = Math.min(Math.floor(steps), 100);
  else steps = null;
  try {
    if (typeof swipe === "function") {
      if (steps !== null) swipe(p1.x, p1.y, p2.x, p2.y, durationMs, steps);
      else swipe(p1.x, p1.y, p2.x, p2.y, durationMs);
      return {
        success: true, action: action,
        data: {
          from: { x: p1.x, y: p1.y }, to: { x: p2.x, y: p2.y },
          durationMs: durationMs, steps: steps, method: "global swipe()",
          coordinatesVerified: p1.verified && p2.verified,
          warning: p1.warning || p2.warning
        },
        error: null
      };
    }
  } catch (e) {
    return { success: false, action: action, data: { from: { x: p1.x, y: p1.y }, to: { x: p2.x, y: p2.y } }, error: "swipe_failed: " + errMsg(e) };
  }
  return { success: false, action: action, data: null, error: "swipe_unavailable: global swipe() not available (VERIFY#14)" };
}

// ---------------------------------------------------------------------------
// 8. 输入文字（VERIFY#15：setText / input / focused().setValue）
// ---------------------------------------------------------------------------
function actionInputText(params, deadlineMs) {
  var action = "input_text";
  if (params === null || typeof params !== "object" || typeof params.text !== "string") {
    return { success: false, action: action, data: null, error: "invalid_params: text (string) required" };
  }
  var text = params.text;
  var clear = Boolean(params.clear);
  var focus = params.focus;
  if (focus !== undefined && focus !== null) {
    if (typeof focus !== "object" || typeof focus.x !== "number" || typeof focus.y !== "number") {
      return { success: false, action: action, data: null, error: "invalid_params: focus needs {x, y}" };
    }
    var fc = checkCoord(focus, "x", "y");
    if (!fc.ok) return { success: false, action: action, data: null, error: fc.error };
    var fr = clickAt(fc.x, fc.y);
    if (!fr.executed) {
      return { success: false, action: action, data: { focus: { x: fc.x, y: fc.y } }, error: "focus_click_unavailable: cannot focus target for input (VERIFY#12 chain)" };
    }
    try {
      sleepFor(300, deadlineMs); // 等键盘弹出
    } catch (e) {
      return { success: false, action: action, data: { focus: { x: fc.x, y: fc.y } }, error: "input_timeout: deadline exceeded after focus (" + errMsg(e) + ")" };
    }
  }
  var applied = null;
  try {
    if (typeof setText === "function") {
      setText(text);
      applied = "setText()";
    } else if (typeof input === "function") {
      var okInput = input(text);
      if (okInput !== false) applied = "input()";
    }
    if (!applied && typeof focused === "function") {
      var fn = focused();
      if (fn && typeof fn.setValue === "function" && fn.setValue(text)) {
        applied = "focused().setValue()";
      }
    }
  } catch (e) {
    return { success: false, action: action, data: { applied: applied }, error: "input_failed: " + errMsg(e) + " (VERIFY#15)" };
  }
  if (!applied) {
    return { success: false, action: action, data: { applied: null }, error: "input_unavailable: no text-input API available (VERIFY#15: setText / input / focused().setValue 均不可用)" };
  }
  // 尽力验证：读回当前 focus 节点文本（失败时如实标 null，不虚报）
  var verified = null;
  try {
    if (typeof focused === "function") {
      var f2 = focused();
      if (f2 && typeof f2.getText === "function") {
        verified = String(f2.getText()) === text;
      }
    }
  } catch (e) {
    verified = null;
  }
  return {
    success: true, action: action,
    data: {
      applied: applied, textLength: text.length,
      clearRequested: clear, clearSupported: false,
      focusedTextMatches: verified
    },
    error: null
  };
}

// ---------------------------------------------------------------------------
// 9. 返回上一页（VERIFY#16）
// ---------------------------------------------------------------------------
function actionBack(params, deadlineMs) {
  var action = "back";
  if (params !== null && typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  if (typeof back === "function") {
    try {
      back();
      return { success: true, action: action, data: { method: "global back()" }, error: null };
    } catch (e) {
      return { success: false, action: action, data: null, error: "back_failed: " + errMsg(e) };
    }
  }
  return { success: false, action: action, data: null, error: "back_unavailable: global back() not available (VERIFY#16)" };
}

// ---------------------------------------------------------------------------
// 10. 启动应用（VERIFY#17：launchApp / launch），并用 getCurrentApp 验证前台
// ---------------------------------------------------------------------------
function actionLaunchApp(params, deadlineMs) {
  var action = "launch_app";
  if (params === null || typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var pkg = (params["package"] !== undefined && params["package"] !== null && String(params["package"]).trim() !== "") ? String(params["package"]).trim() : null;
  var name = (params.name !== undefined && params.name !== null && String(params.name).trim() !== "") ? String(params.name).trim() : null;
  if (!pkg && !name) {
    return { success: false, action: action, data: null, error: "invalid_params: need package or name" };
  }
  var target = pkg ? "package:" + pkg : "name:" + name;
  var launchedWith = null;
  try {
    if (typeof launchApp === "function") {
      var ok = pkg ? launchApp(pkg) : launchApp(name);
      if (ok !== false) launchedWith = "launchApp()";
    }
  } catch (e) {
    launchedWith = null;
  }
  if (launchedWith === null) {
    try {
      if (typeof launch === "function") {
        var ok2 = pkg ? launch(pkg) : launch(name);
        if (ok2 !== false) launchedWith = "launch()";
      }
    } catch (e) {
      launchedWith = null;
    }
  }
  if (launchedWith === null) {
    return { success: false, action: action, data: { target: target }, error: "launch_unavailable: no app-launch API available (VERIFY#17: launchApp / launch 均不可用)" };
  }
  // 等前台切换，用 getCurrentApp 验证（工具成功 ≠ 业务成功，任务书 §5 要求）
  try {
    sleepFor(1200, deadlineMs);
  } catch (e) {
    return { success: true, action: action, data: { target: target, method: launchedWith, foregroundVerified: null, note: "deadline hit before foreground check" }, error: null };
  }
  // 前台验证：优先 getCurrentApp()；本 Auto.js 6 构建实测无该全局（见
  // get_app_state 的 VERIFY#18 结论），兜底用无障碍根节点包名（与
  // get_ui_tree manual walk 同链路，已实机验证可读）。
  var fg = null;
  try {
    if (typeof getCurrentApp === "function") {
      var cur = getCurrentApp();
      if (cur && typeof cur === "object") {
        var matchedPkg = pkg && cur.packageName && String(cur.packageName) === pkg;
        var matchedName = name && (cur.appName === name || cur.name === name);
        if (matchedPkg || matchedName) {
          fg = {
            source: "getCurrentApp()",
            package: cur.packageName ? String(cur.packageName) : null,
            app: cur.appName ? String(cur.appName) : null,
            note: cur.note ? String(cur.note) : null
          };
        } else {
          fg = { source: "getCurrentApp()", package: cur.packageName ? String(cur.packageName) : null, app: cur.appName ? String(cur.appName) : null, matched: false };
        }
      }
    }
  } catch (e) {
    fg = null;
  }
  if (fg === null && pkg) {
    try {
      var rootNode = null;
      if (typeof auto !== "undefined" && auto !== null) {
        if (typeof auto.getRootInActiveWindow === "function") rootNode = auto.getRootInActiveWindow();
        else if (auto.root !== null && auto.root !== undefined) rootNode = auto.root;
      }
      if (rootNode !== null && rootNode !== undefined && rootNode.getPackageName) {
        var rootPkg = String(rootNode.getPackageName());
        if (rootPkg === pkg) {
          fg = { source: "accessibility root getPackageName() (fallback)", package: rootPkg, matched: true };
        } else if (rootPkg !== "" && rootPkg !== "null") {
          fg = { source: "accessibility root getPackageName() (fallback)", package: rootPkg, matched: false, note: "root package does not match target; app may have switched away or launch was in background" };
        }
      }
    } catch (e2) {
      fg = null;
    }
  }
  // 按 name 启动（无 package）时本机无法校验前台：如实标注 warning，避免「假成功」
  // 误导上层 Agent（VERIFY#17 教训：launchApp(name) 未命中应用时静默不打开也不报错）。
  var launchWarning = null;
  if (pkg === null) {
    launchWarning = "launch by name cannot be verified on this build: launchApp(name) silently does nothing when the name matches no installed app, and foreground checking requires a package. If the screen did not change, the launch FAILED — verify with get_ui_tree (root package) or get_app_state and fall back to launching by package or by clicking the desktop icon. Do NOT retry the same name repeatedly.";
  }
  return {
    success: true, action: action,
    data: {
      target: target, method: launchedWith,
      foregroundVerified: fg ? Boolean(fg.matched !== false) : null,
      foreground: fg,
      warning: launchWarning
    },
    error: null
  };
}

// ---------------------------------------------------------------------------
// 11. 等待指定时间（上限 60s，且永远不越过 task deadline）
// ---------------------------------------------------------------------------
function actionWait(params, deadlineMs) {
  var action = "wait";
  var ms = Number(params && params.ms);
  if (!Number.isFinite(ms) || ms < 0) {
    return { success: false, action: action, data: null, error: "invalid_params: ms (non-negative number) required" };
  }
  ms = Math.min(Math.floor(ms), 60000);
  try {
    sleepFor(ms, deadlineMs);
  } catch (e) {
    return { success: false, action: action, data: { requestedMs: ms }, error: "wait_timeout: deadline exceeded (" + errMsg(e) + ")" };
  }
  return { success: true, action: action, data: { waitedMs: ms }, error: null };
}

// ---------------------------------------------------------------------------
// 12. 获取当前前台应用信息（VERIFY#18：getCurrentApp / getRecentApps）
// ---------------------------------------------------------------------------
function actionGetAppState(params, deadlineMs) {
  var action = "get_app_state";
  if (params !== null && typeof params !== "object") {
    return { success: false, action: action, data: null, error: "invalid_params: expected object" };
  }
  var data = {
    current: null, currentSource: null,
    recent: null, recentCount: null,
    screenSize: null, accessibilityReady: null
  };
  try {
    if (typeof getCurrentApp === "function") {
      var cur = getCurrentApp();
      if (cur && typeof cur === "object") {
        data.current = {
          packageName: cur.packageName ? String(cur.packageName) : null,
          app: cur.appName ? String(cur.appName) : null,
          note: cur.note ? String(cur.note) : null
        };
        data.currentSource = "getCurrentApp()";
      } else {
        data.currentSource = "getCurrentApp() returned empty";
      }
    } else {
      data.currentSource = "getCurrentApp not available (VERIFY#18)";
    }
  } catch (e) {
    data.currentSource = "getCurrentApp failed: " + errMsg(e);
  }
  // 兜底（VERIFY#18 实机结论：本 Auto.js 6 构建无 getCurrentApp / getRecentApps）：
  // 用无障碍树根节点的包名识别当前应用（与 get_ui_tree 同链路，实机已验证可读）。
  if (data.current === null) {
    try {
      var rootNode = null;
      if (typeof auto !== "undefined" && auto !== null) {
        if (typeof auto.getRootInActiveWindow === "function") rootNode = auto.getRootInActiveWindow();
        else if (auto.root !== null && auto.root !== undefined) rootNode = auto.root;
      }
      if (rootNode !== null && rootNode !== undefined && rootNode.getPackageName) {
        var pn = String(rootNode.getPackageName());
        if (pn !== "" && pn !== "null" && pn !== "undefined") {
          data.current = { packageName: pn, app: null, note: "from accessibility root node" };
          data.currentSource = "accessibility root getPackageName() (fallback; getCurrentApp unavailable on this build)";
        }
      }
    } catch (e2) {
      data.currentSource = (data.currentSource ? data.currentSource + "; " : "") + "root fallback failed: " + errMsg(e2);
    }
  }
  // 兜底（VERIFY#18 实机结论：本机 getCurrentApp/getRecentApps 全局不存在）：
  // 从无障碍树根节点取当前窗口包名。与 get_ui_tree 的 manual walk 同源，
  // 已实机验证可读（root.package 可取到）。取不到时保持 null，不虚报。
  if (data.current === null) {
    try {
      var rootNode = null;
      if (typeof auto !== "undefined" && auto !== null) {
        if (typeof auto.getRootInActiveWindow === "function") {
          rootNode = auto.getRootInActiveWindow();
        } else if (auto.root !== null && auto.root !== undefined) {
          rootNode = auto.root;
        }
      }
      if (rootNode !== null && rootNode !== undefined && rootNode.getPackageName) {
        var pkgName = String(rootNode.getPackageName());
        if (pkgName !== "") {
          data.current = {
            packageName: pkgName,
            app: null,
            note: "package from accessibility root node (getCurrentApp unavailable on this device)"
          };
          data.currentSource = "auto root node getPackageName() (fallback, VERIFY#18)";
        }
      }
    } catch (e2) {
      data.currentSource = "root-node fallback failed: " + errMsg(e2);
    }
  }
  try {
    if (typeof getRecentApps === "function") {
      var rr = getRecentApps();
      if (rr && rr.length !== undefined) {
        data.recentCount = rr.length;
        data.recent = "retrieved (count=" + rr.length + ")";
      }
    } else {
      data.recent = "getRecentApps not available (VERIFY#18)";
    }
  } catch (e) {
    data.recent = "getRecentApps failed: " + errMsg(e);
  }
  data.screenSize = getScreenSize();
  try {
    data.accessibilityReady = (typeof auto !== "undefined" && auto !== null && typeof auto.isReady === "function") ? Boolean(auto.isReady()) : null;
  } catch (e) {
    data.accessibilityReady = null;
  }
  return { success: true, action: action, data: data, error: null };
}

// ---------------------------------------------------------------------------
// 注册表（dispatcher.js 读取；bridge.js 的测试动作不在此列）
// ---------------------------------------------------------------------------
var ACTIONS = {
  get_device_info: function (p, d) { return actionGetDeviceInfo(p, d); },
  get_screenshot: function (p, d) { return actionGetScreenshot(p, d); },
  get_ui_tree: function (p, d) { return actionGetUiTree(p, d); },
  click: function (p, d) { return actionClick(p, d); },
  click_control: function (p, d) { return actionClickControl(p, d); },
  long_press: function (p, d) { return actionLongPress(p, d); },
  swipe: function (p, d) { return actionSwipe(p, d); },
  input_text: function (p, d) { return actionInputText(p, d); },
  back: function (p, d) { return actionBack(p, d); },
  launch_app: function (p, d) { return actionLaunchApp(p, d); },
  wait: function (p, d) { return actionWait(p, d); },
  get_app_state: function (p, d) { return actionGetAppState(p, d); }
};

module.exports = {
  ACTIONS: ACTIONS,
  ACTION_NAMES: Object.keys(ACTIONS),
  internal: {
    resetScreenBounds: function () {
      screenBounds = null;
    },
    setScreenBounds: function (w, h, source) {
      return recordScreenSize(w, h, source || "test");
    },
    getScreenBounds: function () {
      return screenBounds ? { width: screenBounds.width, height: screenBounds.height, source: screenBounds.source } : null;
    }
  }
};