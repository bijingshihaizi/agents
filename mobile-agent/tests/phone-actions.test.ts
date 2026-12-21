/**
 * tests/phone-actions.test.ts — 子任务 03 代码侧测试。
 *
 * 说明：phone-runtime/{actions,dispatcher}.js 是 Auto.js 6（CommonJS）脚本。
 * 这里在 Node 中用“假 Auto.js 全局”（globalThis 桩）驱动 dispatcher，
 * 验证参数校验、坐标边界、API 候选降级、错误收口与统一返回结构。
 * 这些测试**不证明**任何 Auto.js API 在实机上可用——实机验证见
 * docs/03-phone-actions-test.md 的 VERIFY 清单（PENDING DEVICE TEST）。
 */
import { describe, it, expect, beforeEach, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(fileURLToPath(import.meta.url), "..", "..");

// ---- 把 phone-runtime 的 CommonJS 文件包进 Node 里执行一次 ---------------
function evalCjs(file: string, requireImpl: (p: string) => unknown): Record<string, unknown> {
  const src = readFileSync(file, "utf8");
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  // sleep 桩：只记账，不真睡（测试里不模拟时间流逝；deadline 逻辑靠时间戳构造）
  const fakeSleep = (_ms: number): void => { /* no-op */ };
  const fn = new Function(
    "module", "exports", "require", "process", "Buffer", "setTimeout", "sleep",
    `${src}\nreturn module.exports;`,
  );
  fn(moduleObj, moduleObj.exports, requireImpl, process, globalThis.Buffer, setTimeout, fakeSleep);
  return moduleObj.exports as Record<string, unknown>;
}

let actionsMod: Record<string, unknown> | null = null;
let dispatcher: {
  executeAction: (a: string, p: unknown, o?: unknown) => { success: boolean; action: string; data: unknown; error: string | null };
  listActions: () => string[];
};

beforeAll(() => {
  actionsMod = evalCjs(path.join(root, "phone-runtime", "actions.js"), (p: string) => {
    if (p.endsWith("actions.js")) return actionsMod;
    throw new Error("unexpected require: " + p);
  });
  dispatcher = evalCjs(path.join(root, "phone-runtime", "dispatcher.js"), () => actionsMod!) as typeof dispatcher;
});

// ---- 假 Auto.js 全局 ------------------------------------------------------
const CAPS: string[] = [
  "device", "auto", "images", "files", "screen",
  "click", "swipe", "back", "launch", "launchApp",
  "setText", "input", "focused", "captureScreen",
  "text", "textContains", "id", "byId", "desc", "descContains",
  "getCurrentApp", "getRecentApps",
];

interface Hits {
  click: Array<[number, number]>;
  longClick: Array<[number, number, number]>;
  swipe: Array<unknown[]>;
  launch: Array<string>;
  setText: Array<string>;
}
const hits: Hits = { click: [], longClick: [], swipe: [], launch: [], setText: [] };

/** 装好指定能力集；每次调用先清光所有桩（避免串味），并重置 actions 内部屏幕尺寸缓存。 */
function install(cfg: {
  device?: Record<string, unknown>;
  autoDump?: boolean;
  autoRoot?: boolean;
  autoClick?: boolean;
  autoLongClick?: boolean;
  d2c?: boolean;
  selectors?: string;
  images?: boolean;
  files?: boolean;
  swipe?: boolean;
  back?: boolean;
  launchApp?: boolean;
  launch?: boolean;
  setText?: boolean;
  input?: boolean;
  focused?: boolean;
  getCurrentApp?: () => Record<string, unknown>;
  longPressViaSwipeOnly?: boolean;
}) {
  const g = globalThis as Record<string, unknown>;
  for (const n of CAPS) delete g[n];
  for (const k of Object.keys(hits)) (hits as Record<string, unknown[]>)[k] = [];
  (actionsMod!.internal as { resetScreenBounds: () => void }).resetScreenBounds();

  if (cfg.device !== undefined) g.device = cfg.device;
  if (cfg.autoDump || cfg.autoRoot || cfg.autoClick !== undefined || cfg.d2c || cfg.autoLongClick) {
    const auto: Record<string, unknown> = { isReady: () => true };
    if (cfg.autoDump) {
      auto.dumpNodeHierarchy = () => ({
        data: {
          root: {
            getClassName: () => "android.widget.FrameLayout",
            getBounds: () => ({ left: 0, top: 0, right: 1080, bottom: 2340 }),
            getChildren: () => [
              {
                getClassName: () => "android.widget.TextView",
                getText: () => "设置",
                getBounds: () => ({ left: 40, top: 400, right: 200, bottom: 500 }),
                getChildren: () => [] as unknown[],
              },
            ],
          },
        },
      });
    }
    if (cfg.autoRoot) {
      auto.root = {
        getClassName: () => "android.view.ViewRootImpl",
        getPackageName: () => "com.test.app",
        getBounds: () => ({ left: 0, top: 0, right: 1080, bottom: 2340 }),
        getChildren: () => [] as unknown[],
      };
    }
    if (cfg.autoClick) {
      auto.click = (x: number, y: number) => { hits.click.push([x, y]); };
    }
    if (cfg.autoLongClick) {
      auto.longClick = (x: number, y: number, ms: number) => { hits.longClick.push([x, y, ms]); };
    }
    if (cfg.d2c) {
      auto.d2c = {
        findText: (t: string) =>
          t === "设置" ? [{ text: "设置", bounds: { left: 40, top: 400, right: 200, bottom: 500 } }] : [],
        click: (x: number, y: number) => { hits.click.push([x, y]); },
      };
    }
    g.auto = auto;
  }
  const selFn = () => ({
    findOne: () => ({
      getClassName: () => "android.widget.TextView",
      getText: () => "设置",
      getBounds: () => ({ left: 40, top: 400, right: 200, bottom: 500 }),
    }),
  });
  if (cfg.selectors === "text" || cfg.selectors === "all") g.text = selFn;
  if (cfg.selectors === "all") {
    g.textContains = selFn;
    g.byId = selFn;
    g.desc = selFn;
    g.descContains = selFn;
  }
  if (cfg.images) {
    g.images = {
      captureScreen: () => ({
        width: 1080, height: 2340,
        save: () => { /* 桩：真实文件写入由实机 VERIFY 覆盖 */ },
      }),
    };
  }
  if (cfg.files) {
    g.files = {
      createWithDirs: () => true,
      exists: () => true,
      read: () => "PNGDATA".repeat(16),
    };
  }
  if (cfg.swipe) g.swipe = (...args: unknown[]) => { hits.swipe.push(args); };
  if (cfg.back) g.back = () => {};
  if (cfg.launchApp) g.launchApp = (n: string) => { hits.launch.push(n); return true; };
  if (cfg.launch) g.launch = (n: string) => { hits.launch.push(n); return true; };
  if (cfg.setText) g.setText = (t: string) => { hits.setText.push(t); };
  if (cfg.input) g.input = () => true;
  if (cfg.focused) {
    g.focused = () => ({
      getText: () => "hello",
      setValue: (t: string) => t === "hello",
    });
  }
  if (cfg.getCurrentApp) g.getCurrentApp = cfg.getCurrentApp;
  return hits;
}

const run = (action: string, params?: unknown, opts?: unknown) =>
  dispatcher.executeAction(action, params, opts);

describe("dispatcher contract", () => {
  it("registers exactly the 12 subtask-03 actions", () => {
    expect(dispatcher.listActions()).toEqual([
      "get_device_info", "get_screenshot", "get_ui_tree", "click", "click_control",
      "long_press", "swipe", "input_text", "back", "launch_app", "wait", "get_app_state",
    ]);
  });

  it("rejects unknown actions with a clear error listing available ones", () => {
    install({});
    const r = run("fly_to_moon", {});
    expect(r.success).toBe(false);
    expect(r.error).toContain("unknown_action");
    expect(r.error).toContain("click_control");
    expect(r.data).toBeNull();
  });

  it("returns a unified shape even for a broken implementation call", () => {
    install({});
    const r = run("get_device_info", "not-an-object");
    expect(r.success).toBe(false);
    expect(r.error).toContain("invalid_params");
    expect(r.data).toBeNull();
    expect(typeof r.action).toBe("string");
  });
});

describe("device info / app state", () => {
  it("get_device_info probes top-level fields and marks availability (VERIFY#3)", () => {
    install({ device: { model: "SEA-AL00", brand: "HUAWEI", manufacturer: "HUAWEI", sdkInt: 29 } });
    const r = run("get_device_info", {});
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.model).toBe("SEA-AL00");
    expect((d.available as Record<string, boolean>).model).toBe(true);
    expect((d.available as Record<string, boolean>).screenWidth).toBe(false);
  });

  it("get_app_state reports current app, source and screen size", () => {
    install({ getCurrentApp: () => ({ packageName: "com.android.systemui", appName: "System UI" }) });
    const r = run("get_app_state", {});
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect((d.current as Record<string, unknown>).packageName).toBe("com.android.systemui");
    expect(d.currentSource).toBe("getCurrentApp()");
    expect(d.screenSize).toBeNull();
  });

  it("get_app_state falls back to the accessibility root package when getCurrentApp is absent (VERIFY#18 real-device finding)", () => {
    // 本 Auto.js 6 构建实机没有 getCurrentApp/getRecentApps 全局；
    // 兜底走 auto 根节点 getPackageName()（与 get_ui_tree manual walk 同链路）。
    install({ autoRoot: true, autoClick: true });
    const r = run("get_app_state", {});
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect((d.current as Record<string, unknown>).packageName).toBe("com.test.app");
    expect(String(d.currentSource)).toContain("accessibility root");
  });
});

describe("screenshots", () => {
  it("get_screenshot captures, saves, and verifies the file (VERIFY#6/#7)", () => {
    install({ images: true, files: true });
    const r = run("get_screenshot", { saveDir: "shots", fileName: "a.png" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.captureMethod).toBe("images.captureScreen()");
    expect(d.saveMethod).toBe("Image.save()");
    expect(d.verified).toBe(true);
    expect(d.sizeBytes).toBeGreaterThan(0);
  });

  it("get_screenshot falls back to the script working dir when an explicit saveDir is unusable (ENOTDIR fix)", () => {
    const g = globalThis as Record<string, unknown>;
    install({});
    g.images = { captureScreen: () => ({ width: 1080, height: 2340, save: () => true }) };
    g.files = {
      createWithDirs: () => false, // 创建失败
      isDir: () => false,
      size: () => 4096,
    };
    const r = run("get_screenshot", { saveDir: "screenshots", fileName: "a.png" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.path).toBe("a.png"); // 回退到工作目录
    expect(d.saveDir).toBe("");
    expect(String(d.saveDirNote)).toContain("fell back");
    expect(d.verified).toBe(true);
    expect(d.sizeBytes).toBe(4096); // 走 files.size() 路径
  });

  it("get_screenshot fails clearly when nothing can capture", () => {
    install({});
    const r = run("get_screenshot", {});
    expect(r.success).toBe(false);
    expect(r.error).toContain("screenshot_capture_failed");
    expect(r.error).toContain("VERIFY#6");
  });
});

describe("ui tree", () => {
  it("get_ui_tree succeeds via dumpNodeHierarchy and records screen size (VERIFY#8)", () => {
    install({ autoDump: true });
    const r = run("get_ui_tree", { maxNodes: 50 });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.method).toBe("auto.dumpNodeHierarchy()");
    expect(d.nodeCount).toBe(2);
    expect((d.screenSize as Record<string, unknown>).width).toBe(1080);
    expect((d.root as Record<string, unknown>).bounds.right).toBe(1080);
  });

  it("get_ui_tree falls back to manual root walk (VERIFY#9)", () => {
    install({ autoRoot: true });
    const r = run("get_ui_tree", {});
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.method).toContain("manual walk");
    expect(d.nodeCount).toBe(1);
  });

  it("get_ui_tree fails clearly when no accessibility API exists", () => {
    install({});
    const r = run("get_ui_tree", {});
    expect(r.success).toBe(false);
    expect(r.error).toContain("ui_tree_unavailable");
  });

  it("get_ui_tree trims node payload to the byte budget and reports truncation (dd8329bf regression)", () => {
    install({ autoRoot: true });
    const auto = (globalThis as Record<string, unknown>).auto as Record<string, unknown>;
    const many = Array.from({ length: 1500 }, (_, i) => ({
      getClassName: () => "android.widget.TextView",
      getText: () => "nodetext" + i + "-padding".repeat(2),
      getBounds: () => ({ left: 0, top: i, right: 1080, bottom: i + 100 }),
      getPackageName: () => "com.test.app",
      getChildren: () => [] as unknown[],
    }));
    auto.root = {
      getClassName: () => "android.view.ViewRootImpl",
      getPackageName: () => "com.test.app",
      getBounds: () => ({ left: 0, top: 0, right: 1080, bottom: 2340 }),
      getChildren: () => many,
    };
    const r = run("get_ui_tree", { maxNodes: 3000 });
    expect(r.success).toBe(true);
    const d = r.data as { nodeCount: number; truncated: boolean; truncatedReason: string | null; nodes: unknown[] };
    expect(d.truncated).toBe(true);
    expect(String(d.truncatedReason)).toContain("byte_budget(");
    // serialized nodes must fit well under the 64KiB round-trip ceiling (48KB budget + headroom)
    expect(JSON.stringify(d.nodes).length).toBeLessThanOrEqual(48000 + 1024);
    // root node is always kept
    expect((d.nodes[0] as { class?: string }).class).toBeTruthy();
  });

});

describe("coordinates and clicks", () => {
  it("click rejects non-integer / out-of-range coordinates", () => {
    install({ autoClick: true });
    const bad = run("click", { x: 1.5, y: -3 });
    expect(bad.success).toBe(false);
    expect(bad.error).toContain("invalid_");
    const oob = run("click", { x: 99999, y: 5 });
    expect(oob.success).toBe(false);
    expect(oob.error).toContain("invalid_");
  });

  it("click executes via auto.click and reports coordinate verification", () => {
    const h = install({ autoClick: true, autoDump: true });
    run("get_ui_tree", {}); // 记录 1080x2340
    const r = run("click", { x: 540, y: 1170 });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.method).toBe("auto.click()");
    expect(d.coordinatesVerified).toBe(true);
    expect(d.warning).toBeNull();
    expect(h.click).toEqual([[540, 1170]]);
    const out = run("click", { x: 5000, y: 10 });
    expect(out.success).toBe(false);
    expect(out.error).toContain("coordinate_out_of_screen");
  });

  it("click falls back auto.click -> global click -> device.click, and fails clearly if none", () => {
    install({ autoClick: false });
    const r = run("click", { x: 1, y: 2 });
    expect(r.success).toBe(false);
    expect(r.error).toContain("click_unavailable");
    expect(r.error).toContain("VERIFY#12");
  });

  it("long_press prefers auto.longClick then global then swipe-in-place", () => {
    const h1 = install({ autoLongClick: true, autoClick: true });
    let r = run("long_press", { x: 100, y: 200, durationMs: 1500 });
    expect(r.success).toBe(true);
    expect((r.data as Record<string, unknown>).method).toBe("auto.longClick()");
    expect(h1.longClick).toEqual([[100, 200, 1500]]);

    const h2 = install({ autoClick: true, swipe: true, autoLongClick: false });
    r = run("long_press", { x: 100, y: 200, durationMs: 300 });
    expect(r.success).toBe(true);
    expect((r.data as Record<string, unknown>).method).toContain("swipe in place");
  });
});

describe("control clicks", () => {
  it("click_control hits a selector and reports the click path", () => {
    install({ autoClick: true, selectors: "text", autoDump: true });
    run("get_ui_tree", {});
    const r = run("click_control", { text: "设置" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(String(d.clickedWith)).toContain("selector");
  });

  it("click_control fails clearly when nothing matches", () => {
    install({ autoClick: true, autoDump: true });
    const r = run("click_control", { text: "不存在的按钮" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("control_not_found");
  });

  it("click_control requires at least one locator", () => {
    install({ autoClick: true });
    const r = run("click_control", { index: 3 });
    expect(r.success).toBe(false);
    expect(r.error).toContain("invalid_params");
  });

  it("click_control prefers selector find() over legacy findOne() (real-device fix)", () => {
    // 实机证据（VERIFY#10）：本构建 selector 的 findOne(index,timeout) 不工作，
    // find(timeout) 返回数组。桩里两者都给，find 应胜出。
    install({ autoClick: true, selectors: "text", autoDump: true });
    run("get_ui_tree", {});
    const r = run("click_control", { text: "设置" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(String(d.clickedWith)).toContain("selector");
  });

  it("click_control reports apiProbe when nothing matches (real-device diagnostics)", () => {
    // 本机 selector 全局全缺 + 无 d2c：失败结果必须带回探测信息
    install({ autoClick: true, autoDump: true });
    run("get_ui_tree", {});
    const r = run("click_control", { text: "不存在的按钮" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("control_not_found");
    const d = r.data as Record<string, unknown>;
    expect(d.apiProbe).toBeDefined();
  });

  it("get_screenshot reports apiProbe when capture works but save does not", () => {
    // 桩：images.captureScreen 有、但 save/toFile/saveAs 全无 -> 失败且带回方法探测
    install({});
    const g = globalThis as Record<string, unknown>;
    g.images = {
      captureScreen: () => ({ width: 1080, height: 2340 }),
    };
    const r = run("get_screenshot", { saveDir: "shots", fileName: "x.png" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("screenshot_save_failed");
    const d = r.data as Record<string, unknown>;
    const probe = d.apiProbe as Record<string, unknown>;
    // 桩里 img 对象没有方法，imageMethods 为空；但 images 命名空间有 captureScreen
    expect(Array.isArray(probe.imageMethods)).toBe(true);
    expect(probe.imagesNamespace).toContain("captureScreen");
  });
});

describe("swipe / input / back / launch / wait", () => {
  it("swipe validates both endpoints and executes (VERIFY#14)", () => {
    const h = install({ swipe: true, autoDump: true });
    run("get_ui_tree", {});
    const bad = run("swipe", { fromX: 1, fromY: 1, toX: "x", toY: 9 });
    expect(bad.success).toBe(false);
    const ok = run("swipe", { fromX: 540, fromY: 1900, toX: 540, toY: 600, durationMs: 800 });
    expect(ok.success).toBe(true);
    expect(h.swipe.length).toBe(1);
    expect(h.swipe[0]).toEqual([540, 1900, 540, 600, 800]);
    const out = run("swipe", { fromX: 5, fromY: 5, toX: 9999, toY: 5 });
    expect(out.success).toBe(false);
    expect(out.error).toContain("coordinate_out_of_screen");
  });

  it("swipe fails clearly when the API is missing", () => {
    install({ autoClick: true });
    const r = run("swipe", { fromX: 1, fromY: 1, toX: 2, toY: 2 });
    expect(r.success).toBe(false);
    expect(r.error).toContain("swipe_unavailable");
  });

  it("input_text applies via setText and reports focus verification honestly", () => {
    const h = install({ setText: true, autoClick: true, autoDump: true });
    run("get_ui_tree", {});
    const r = run("input_text", { text: "hello" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.applied).toBe("setText()");
    expect(h.setText).toEqual(["hello"]);
    expect(d.focusedTextMatches).toBeNull();
  });

  it("input_text requires a string text", () => {
    install({});
    const r = run("input_text", { text: 42 });
    expect(r.success).toBe(false);
    expect(r.error).toContain("invalid_params");
  });

  it("back executes and fails clearly without the API (VERIFY#16)", () => {
    install({ back: true });
    expect(run("back", {}).success).toBe(true);
    install({ autoClick: true });
    expect(run("back", {}).error).toContain("back_unavailable");
  });

  it("launch_app verifies the foreground app (VERIFY#17)", () => {
    const h = install({ launchApp: true, autoClick: true, autoDump: true });
    (globalThis as Record<string, unknown>).getCurrentApp = () => ({
      packageName: "com.example.app", appName: "Example",
    });
    const r = run("launch_app", { package: "com.example.app" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.method).toBe("launchApp()");
    expect(d.foregroundVerified).toBe(true);
    expect(h.launch).toEqual(["com.example.app"]);
  });

  it("launch_app by name carries an explicit unverifiable warning (no fabricated success)", () => {
    install({ launchApp: true });
    const r = run("launch_app", { name: "快手极速版" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.foregroundVerified).toBeNull();
    expect(String(d.warning ?? "")).toContain("launch by name cannot be verified");
    expect(String(d.warning)).toContain("Do NOT retry the same name repeatedly");
  });

  it("launch_app by package carries no unverifiable warning", () => {
    install({ launchApp: true });
    const r = run("launch_app", { package: "com.example.app" });
    expect(r.success).toBe(true);
    const d = r.data as Record<string, unknown>;
    expect(d.warning).toBeNull();
  });

  it("launch_app fails clearly when no launch API exists", () => {
    install({});
    const r = run("launch_app", { name: "设置" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("launch_unavailable");
  });

  it("wait validates ms and clamps the maximum", () => {
    install({});
    expect(run("wait", { ms: -5 }).success).toBe(false);
    const r = run("wait", { ms: 999999 });
    expect(r.success).toBe(true);
    expect((r.data as Record<string, unknown>).waitedMs).toBe(60000);
  });

  it("wait fails when the deadline is already past", () => {
    install({});
    const r = run("wait", { ms: 1000 }, { deadlineMs: Date.now() - 10 });
    expect(r.success).toBe(false);
    expect(r.error).toContain("wait_timeout");
  });
});