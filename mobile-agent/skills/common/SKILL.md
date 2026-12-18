---
name: inspect-before-act
description: General principle: inspect the screen/UI before acting and re-verify the outcome after each action; a tool-level ok is not a business success.
scenario: Any phone task where the next step depends on what is actually on screen — locating a button, confirming a state, choosing coordinates.
preconditions: Device online; read-only inspection tools (phone_get_screen / phone_get_ui_tree / phone_get_app_state) are available.
tools: "phone_get_screen, phone_get_ui_tree, phone_get_app_state"
status: unverified
tags: "methodology, inspect, verify, read-only"
---

## 操作步骤

1. Before any side-effect action, locate the target: prefer `phone_get_ui_tree` (node-level, a small cap such as 100–200) and fall back to `phone_get_screen` when the tree is too dense or the target is visual-only.
2. Read the current state with `phone_get_app_state` when the task is about "which app is in the foreground".
3. After a side-effect action, re-inspect (fresh screenshot / UI tree / app state) before declaring the business outcome.

## 成功判断

The inspected state matches the intended target (correct coordinates chosen, correct foreground app, expected element present). This is a methodological check, not a single tool result.

## 失败处理

- Tree too dense / slow: lower the node cap or use the screenshot instead.
- Target not found: re-plan rather than repeating the same failed call.
- Inspection tool times out: the device may be busy; `phone_wait` then retry once, otherwise report the blocker.

## 风险说明

- These are read-only tools: no side effects, no authorization required.
- The principle itself is general guidance; it has not been tied to one verified device run, so it is marked **unverified** and must be re-checked against real tool results.

## 验证状态

- **unverified** — author-written methodology, not yet confirmed as a single end-to-end device flow.
