# 子任务 03 交付物：Auto.js 6 手机执行器 — 接口规范、API 兼容性清单与实机测试说明

> 生成时间：2026-12-16（Asia/Shanghai）
> 对应子任务书：`docs/work/子任务书 03：Auto.js 6 手机执行器.md`
> 交付代码：`phone-runtime/actions.js`（12 动作实现）+ `phone-runtime/dispatcher.js`（独立分发器）
> 实机环境：电脑 192.168.5.3（0.0.0.0:8130），手机 HUAWEI SEA-AL00 @ 192.168.5.17，Auto.js 6，Android 10（sdkInt 29），分辨率 1080×2340
> 与总体任务书约束的关系：不使用未经验证的 Auto.js 6 API；每个原生调用点都带 VERIFY 编号，**实机验证通过前一律只算“候选”**。

## 1. 架构（不扩范围）

- 手机端：`bridge.js`（子任务 02 的轮询器，主循环仍只管 HTTP/超时/防重复）→
  `dispatcher.executeAction(action, params, { deadlineMs })` → `actions.js` 注册表中的 12 个实现。
  动作细节**不在轮询循环里**（子任务书 03 “必须建立独立的动作分发器”）。
- 动作间不共享可变状态，唯一的例外是屏幕尺寸缓存（`get_ui_tree` 成功后记录根节点
  bounds 供坐标边界检查用；这与子任务 02 VERIFY#3 的结论一致：本环境 `screen`
  全局与 device 屏幕字段取不到，屏幕尺寸由控件树根节点兜底）。
- 分发器统一超时收口：`deadlineMs`（= 任务创建时 + task.timeoutMs）既被动作内部分片
  sleep 检查，也在返回前核对一次；越界动作以 `action_timeout` 收口，不把超时留给 PC 端。
- PC 端 `npm run assign:task` 白名单已扩展为 15 个动作（3 个测试 + 12 个执行器），
  用于逐项实机派发。截图文件保留在手机端（`files` 相对路径 `screenshots/` 目录），
  结果 JSON 只回传路径/校验状态/字节数，不放大 HTTP 包体；截图整文件回传电脑
  属子任务 04/12 范围（不提前做）。

## 2. 统一返回结构（子任务书 03 要求）

每个动作（经 dispatcher）返回：

```json
{ "success": true, "action": "click", "data": { }, "error": null }
```

失败时 `success:false`、`error` 为明确错误码（见 §3 各动作 error 前缀）。
bridge.js 将其映射为任务结果（result=data / error）回传 PC 端，PC 端按
`success` 记 completed/failed。

## 3. 动作接口（12 个）

通用坐标约定：x/y 必须是 0..20000 的整数；一旦 `get_ui_tree` 记录过屏幕尺寸，
坐标还必须在屏幕内，否则 `coordinate_out_of_screen`。未记录屏幕尺寸时，
坐标只受 0..20000 上限约束，结果中 `coordinatesVerified:false` + `warning`
如实标注，不虚报。

| 动作 | 参数 | 成功 data 要点 | 失败 error 前缀 |
|------|------|----------------|-----------------|
| `get_device_info` | `{}` 可省略 | model/brand/manufacturer/sdkInt + available 标记 + screen（兜底尺寸） | `invalid_params` |
| `get_screenshot` | `{saveDir?, fileName?}` | path / captureMethod / saveMethod / **verified+sizeBytes（落盘读回验证）** | `screenshot_capture_failed` / `screenshot_save_failed` / `screenshot_verify_failed` |
| `get_ui_tree` | `{maxNodes?}` 默认 800，上限 3000 | method / root / nodeCount / nodes / screenSize | `ui_tree_unavailable` / `ui_tree_failed`（明确失败，不静默） |
| `click` | `{x, y}` | method（实际命中的候选）/ coordinatesVerified | `invalid_*` / `coordinate_out_of_screen` / `click_unavailable` |
| `click_control` | `{text?, id?, desc?, index?, waitMs?}` 至少一个定位符 | clickedWith（selector 或 d2c 链路）/ matched | `control_not_found` / `control_coordinates_out_of_screen` / `control_click_timeout` |
| `long_press` | `{x, y, durationMs?}` 默认 800，上限 5000 | method（auto.longClick / global / swipe 伪长按近似） | `long_press_unavailable` |
| `swipe` | `{fromX, fromY, toX, toY, durationMs?, steps?}` | from / to / durationMs / method | `swipe_unavailable` / `swipe_failed` / 坐标错误 |
| `input_text` | `{text, clear?, focus?{x,y}}` | applied（setText()/input()/focused().setValue()）/ focusedTextMatches（可为 null=无法验证） | `input_unavailable` / `focus_click_unavailable` / `input_failed` |
| `back` | `{}` 可省略 | method=`global back()` | `back_unavailable` |
| `launch_app` | `{package? \| name?}` | method / **foregroundVerified（getCurrentApp 二次验证）** / foreground | `launch_unavailable` |
| `wait` | `{ms}` 上限 60000 | waitedMs | `wait_timeout`（任务 deadline 已过） |
| `get_app_state` | `{}` 可省略 | current / currentSource / recent / screenSize / accessibilityReady | `invalid_params` |

副作用与人工授权（总体任务书 §5 要求定义）：
- 只读：`get_device_info`、`get_screenshot`（只写本机截图文件）、`get_ui_tree`、`get_app_state`、`wait`。
- 有副作用、低风险：`click`、`long_press`、`swipe`、`back`。
- 有副作用、中风险：`input_text`（写入文本）、`click_control`（按控件点击）。
- 高风险（建议后续 MCP/Agent 层接人工确认）：`launch_app`（切换应用，可能打断用户）。
  授权机制在子任务 11 实现，本任务只标注。

## 4. Auto.js 6 API 兼容性验证清单（实机前逐点 VERIFY）

| 编号 | 调用点 | 候选 API | 状态 |
|------|--------|----------|------|
| VERIFY#3（子任务 02 已实锤） | device_info | `device.model/brand/manufacturer/sdkInt` | **PASS（2026-12-16 20:30 实机）** |
| VERIFY#6 | get_screenshot 捕获 | `images.captureScreen()` → 全局 `captureScreen()` | PASS（实机：images.captureScreen() 命中，1080×2340） |
| VERIFY#7 | get_screenshot 保存 | `Image.save(path)` → `images.toFile()` → `images.saveAs()`；目录创建 `files.createWithDirs` | PASS（实机：images.save() 命中；Image.save / toFile / saveAs 本构建不可用） |
| VERIFY#5 | get_screenshot 读回 | `files.exists` / `files.read`（子任务 02 遗留可选项，顺带验证） | PASS（实机 2026-12-16 23:31：files.size() 读回 verified=true，152929 字节） |
| VERIFY#8 | get_ui_tree | `auto.waitFor()` + `auto.dumpNodeHierarchy()` | 本构建不可用（auto.dumpNodeHierarchy 不存在；已由 VERIFY#9 手工遍历兜底，实机 PASS） |
| VERIFY#9 | get_ui_tree 兜底 | 手工遍历：`auto.getRootInActiveWindow()` / `auto.root` + `getChildren()` | PASS（实机：auto 手工遍历 103 节点，根 bounds 1080×2340 记录成功） |
| VERIFY#10 | click_control | selector 族：`text / textContains / id / byId / desc / descContains` + `findOne` | PASS（实机：textContains selector 命中 TextView -> global click()） |
| VERIFY#11 | click_control 兜底 | `auto.d2c.findText / auto.d2c.click` | 未触发（候选链在 VERIFY#10 已命中即止，auto.d2c 未使用；保留为后续兜底） |
| VERIFY#12 | click | `auto.click(x,y)` → 全局 `click(x,y)` → `device.click(x,y)` | PASS（实机：global click() 命中；auto.click 本构建不可用） |
| VERIFY#13 | long_press | `auto.longClick(x,y,ms)` → 全局 `longClick(x,y,ms)` → swipe 原地（近似，结果中标注） | PASS（实机兜底路径：swipe 原地近似；auto.longClick / global longClick 本构建不可用，结果已标 approximate） |
| VERIFY#14 | swipe | 全局 `swipe(x1,y1,x2,y2,ms[,steps])` | PASS（实机：global swipe() 命中） |
| VERIFY#15 | input_text | `setText(text)` → `input(text)` → `focused().setValue(text)` | PASS（实机：setText() applied；读回验证未实现，focusedTextMatches 如实为 null） |
| VERIFY#16 | back | 全局 `back()` | PASS（实机：global back() 命中） |
| VERIFY#17 | launch_app | `launchApp(pkg\|name)` → `launch(pkg\|name)` + `getCurrentApp()` 前台二次验证 | PASS（实机：launch() 命中；launchApp 不可用；无障碍根包名前台验证 matched=true） |
| VERIFY#18 | get_app_state | `getCurrentApp()` / `getRecentApps()` / `auto.isReady()` | PASS（实机兜底路径：无障碍根 getPackageName；getCurrentApp / getRecentApps 本构建不可用） |

> 说明：候选链是“逐项探测、命中即用、未命中明确报错”，运行结果里的
> `method` 字段就是实机命中的那个候选——VERIFY 通过与否以**实机日志中
> method 实际命中**为准，代码里的探测顺序不能代替实机证据。

## 5. 实机测试步骤（证据要求：每项必须有执行日志或截图证据）

前置：手机已注册（bridge.js 运行中，`device registered`），电脑端不要同时跑
`npm run dev`（同一端口）；任务结果在 PC 控制台 `[assign-task] FINAL ...` 可见。

```text
 1. 电脑：npm run assign:task -- --action=get_device_info            （基线信息）
 2. 电脑：npm run assign:task -- --action=get_ui_tree                （记录 1080x2340，驱动 VERIFY#8/#9）
 3. 电脑：npm run assign:task -- --action=get_screenshot             （VERIFY#6/#7/#5；证据=手机侧 screenshots/ 目录 + 结果 JSON verified/sizeBytes）
 4. 电脑：npm run assign:task -- --action=click --params={"x":540,"y":1000}
    证据：结果 method + 随后 get_screenshot 或 get_app_state 反映点击后界面变化
 5. 电脑：npm run assign:task -- --action=swipe --params={"fromX":540,"fromY":1900,"toX":540,"toY":600,"durationMs":800}
 6. 电脑：npm run assign:task -- --action=input_text --params={"text":"mobile-agent-test","focus":{"x":540,"y":800}}
    （先 launch_app 到一个有输入框的界面，如设置搜索框）
 7. 电脑：npm run assign:task -- --action=launch_app --params={"package":"com.android.settings"}
    证据：结果 foregroundVerified=true + foreground.package
 8. 电脑：npm run assign:task -- --action=get_app_state
 9. 电脑：npm run assign:task -- --action=back
10. 电脑：npm run assign:task -- --action=click_control --params={"text":"设置"}
11. 电脑：npm run assign:task -- --action=long_press --params={"x":540,"y":1000}
12. 电脑：npm run assign:task -- --action=wait --params={"ms":2000}
```

每个动作记录：PC 侧 `FINAL status=` 与 result JSON（= 动作 data）+ 手机 Auto.js
日志行（`task received` / `task result accepted`）。任一动作失败时，先读错误码
（§3 前缀）判断是参数、越界还是 API 缺失，再按 §4 对应 VERIFY 项改候选。

## 5b. 实机执行记录（2026-12-16 23:31，一键驱动 npm run test:phone-actions，12/12 ALL COMPLETED）

证据文件：`data/phone-actions-evidence/01…12-*.json`（每条动作的 result JSON，taskId 全程一致）。
实机环境：手机 HUAWEI SEA-AL00 @ 192.168.5.17（Auto.js 6），电脑 192.168.5.3:8130，
操作场景：launch_app 打开 设置 → 控件树/截图 → 坐标/长按/滑动 → 控件点击 → 输入 → 返回。

| # | 动作 | 状态 | 实机命中（result 关键字段） |
|---|------|------|------------------------------|
| 1 | get_device_info | PASS | model=SEA-AL00 / brand=HUAWEI / sdkInt=29（VERIFY#3 复证） |
| 2 | launch_app | PASS | method=launch()；foregroundVerified=true（无障碍根包名兜底命中 com.android.settings） |
| 3 | get_ui_tree | PASS | manual walk **103 节点**，根 bounds 1080×2340 → screenSize 记录成功 |
| 4 | get_screenshot | PASS | images.captureScreen()+images.save()，path=settings.png（脚本工作目录），**verified=true，sizeBytes=152929，1080×2340** |
| 5 | click | PASS | global click()，coordinatesVerified=**true**（屏幕尺寸已记录后越界检查生效） |
| 6 | long_press | PASS | swipe 原地近似（本构建无真长按 API，结果已标 approximate） |
| 7 | swipe | PASS | global swipe()，coordinatesVerified=true |
| 8 | click_control | PASS | textContains('设置') 命中 TextView「更多 WLAN 设置」bounds(72,614,433,679) 中心(252,646) -> global click() |
| 9 | input_text | PASS | setText() applied（focusedTextMatches=null 如实标注：读回验证未实现） |
| 10 | back | PASS | global back() |
| 11 | get_app_state | PASS | current=com.android.settings（无障碍根兜底）；screenSize=1080×2340 |
| 12 | wait | PASS | waitedMs=2000，deadline 机制正常 |

本构建 Auto.js 6 能力实测结论（不假设、以实机命中为准）：
- **可用**：global click / swipe / back / launch / setText / images.captureScreen+save / files.size / auto 手工遍历（getChildCount+getChild）。
- **不可用（本构建缺失）**：auto.dumpNodeHierarchy、auto.click、auto.longClick、launchApp、getCurrentApp、getRecentApps、device.click、Image.save、images.toFile/saveAs、selector 全局 text()（但 selector 实例上 textContains/text 构造可用——经 auto 载体）。
- 屏幕尺寸唯一可靠来源：控件树根节点 bounds（1080×2340，与本设备规格一致）。

## 6. 代码测试（本机 Node，实际执行）

| 命令 | 结果 | 退出码 |
|------|------|--------|
| `node --check phone-runtime/actions.js` | 语法有效 | 0 |
| `node --check phone-runtime/dispatcher.js` | 语法有效 | 0 |
| `node --check phone-runtime/bridge.js` | 语法有效 | 0 |
| `npx vitest run tests/phone-actions.test.ts` | 26/26 passed | 0 |
| `npm test`（全量） | 见 PROJECT_STATUS | 0 |

> 这些 Node 侧测试用假 Auto.js 全局桩验证**参数校验、坐标边界、候选降级、
> 错误收口、统一返回结构**，不代表实机可用；实机结论以 §5 执行结果为准。

## 7. 已知限制（如实记录，不虚报）

- `input_text.clear`：请求了但当前候选链没有可靠的“清空输入框”API（盲发退格
  不可靠），结果中 `clearRequested:true / clearSupported:false` 如实标注；
  实机若发现 `setText` 覆盖语义可清，再补记。
- `long_press` 的 swipe 原地近似只在 `auto.longClick`/`longClick` 都不可用时
  才会用，结果中 `method` 会标注 approximate。
- 截图/控件树文件不上传电脑端（包体与协议范围限制）；整文件回传属子任务 04。
- 各动作候选链里的“命中顺序”不等价于“API 支持”：一切以实机命中记录为准（§4）。
