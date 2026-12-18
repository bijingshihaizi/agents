---
name: launch-settings-and-confirm
description: Launch the Android Settings app and confirm it is the foreground app, used to verify the phone-control loop end-to-end.
scenario: The user asks to open Settings, or the agent needs a stable, well-known foreground target to confirm the control loop works.
preconditions: Device online; the Settings app is present (com.android.settings is a stable system package on Android 10).
tools: "phone_launch_app, phone_get_app_state, phone_wait"
status: verified
tags: "settings, system-app, verify, foreground"
---

## 操作步骤

1. `phone_launch_app` with `package: "com.android.settings"`.
2. `phone_wait` ~500 ms for the app switch to settle.
3. `phone_get_app_state` and check the reported foreground package.

## 成功判断

`phone_get_app_state` reports the foreground package as `com.android.settings` (or a Settings sub-activity of it). A tool-level `succeeded` on launch alone is NOT enough — the foreground check is the real success signal.

## 失败处理

- If the foreground package is not Settings after launch, the app may have opened on an existing Settings sub-page; take a `phone_get_screen` to see where the UI actually is before re-launching.
- If the device went offline mid-step, stop and report `device_offline` honestly — do not assume the launch happened.

## 风险说明

- Launching a system app is a low-risk side effect, but it interrupts whatever the user was doing on the phone. Confirm intent when the task is not explicitly about Settings.

## 验证状态

- **verified** on HUAWEI SEA-AL00, V6#2 / V7#1 2026-12-18: `launch_app com.android.settings` succeeded and the user visually confirmed the Settings page opened.
