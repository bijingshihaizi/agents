# 子任务书 05：手机 MCP Server

## 任务目标

将手机操作能力封装为 MCP Tools，使 Agent 可以通过标准 MCP 协议调用手机。

## 工作内容

建立 MCP Server，并提供以下工具：

- phone_get_screen
- phone_get_ui_tree
- phone_click
- phone_long_press
- phone_swipe
- phone_input
- phone_launch_app
- phone_back
- phone_wait
- phone_get_app_state

## 要求

1. 使用当前稳定 MCP SDK。
2. 每个 Tool 必须定义输入 Schema。
3. 参数校验失败时返回明确错误。
4. Tool 调用转发给 Phone Bridge。
5. 必须等待实际执行结果。
6. 设置工具调用超时。
7. 保留工具调用日志。
8. 设备离线时返回明确错误。
9. 不允许 MCP 直接操作 Auto.js。
10. 不允许 MCP 假造执行成功。

## 验收标准

通过 MCP Client 实际调用每个工具，并在真实手机上观察对应动作。

## 交付物

- src/mcp/
- MCP 工具清单。
- MCP 测试报告。
- 工具参数文档。

完成后停止。