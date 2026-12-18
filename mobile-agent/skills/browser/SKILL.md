---
name: open-huawei-browser-search
description: Open the HUAWEI system browser (com.huawei.browser) by name and reach its search/address bar on a HUAWEI SEA-AL00.
scenario: The user asks to open the browser or search for something on the phone.
preconditions: Device online; Auto.js 6 foreground-able; a browser is installed (on HUAWEI SEA-AL00 the launcher name 浏览器 resolves to com.huawei.browser; Chrome package names do NOT resolve).
tools: "phone_launch_app, phone_get_ui_tree, phone_click, phone_input, phone_wait, phone_get_app_state"
status: verified
tags: "browser, huawei, search, web"
---

## 操作步骤

1. `phone_launch_app` with `name: "浏览器"`. Confirm the result is `succeeded`.
2. `phone_wait` ~1000 ms for the browser to settle.
3. `phone_get_ui_tree` (a small node cap, e.g. 100–200) to locate the search/address bar.
4. `phone_click` the search/address bar at its coordinates.
5. `phone_input` the keyword.
6. `phone_get_app_state` to confirm the browser is in the foreground and the search field shows the typed text.

## 成功判断

The browser is the foreground app and the typed keyword is visible in the search/address field (confirmed by a fresh screenshot or UI tree, not just a tool-level `succeeded`).

## 失败处理

- `phone_launch_app` fails by `name`: do NOT hammer the same name. Try a different name variant, or fall back to the launcher and `phone_click` the browser icon (locate it first via `phone_get_ui_tree`).
- Search bar not found in the UI tree: take a `phone_get_screen` screenshot, re-locate; if the UI is frozen on a permission/interstitial page, ask the user to dismiss it — do not loop.

## 风险说明

- Launching an app and entering search terms are side-effect actions; the authorization gate still applies to high-risk steps.
- Coordinate-based clicks are device-specific; verify the target with a fresh screenshot before declaring success.

## 验证状态

- **verified** on HUAWEI SEA-AL00 (1080×2340), V7#2 2026-12-18: `launch_app name:"浏览器"` succeeded (com.huawei.browser); ui_tree ×2 + click ×2 all succeeded and the search/address page opened. The exact search-bar coordinates depend on the current UI state and must be re-located per run.
