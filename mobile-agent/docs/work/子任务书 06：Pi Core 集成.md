# 子任务书 06：Pi Core 集成

## 任务目标

将已经验证的 Pi Core 接入 Mobile Agent，建立真正的模型对话能力。

## 工作内容

1. 初始化 Pi Core。
2. 配置模型 Provider。
3. 配置 API Key。
4. 配置模型名称。
5. 建立 Agent System Prompt。
6. 接入 MCP Server。
7. 实现基本对话循环。
8. 读取模型返回内容。
9. 支持工具调用。
10. 支持连续对话。

## 重要约束

- 必须使用当前实际安装版本支持的 API。
- 不得凭空编写 Pi Core API。
- 优先复用 Pi Core 原有能力。
- 不允许重复开发模型协议适配器。
- 不得将所有业务逻辑放入 System Prompt。
- 不得修改 Pi Core 源码来规避集成问题。

## 验收标准

1. Agent 能正常接入模型。
2. 用户可以发送自然语言。
3. Agent 能正常回复。
4. Agent 能识别可用手机工具。
5. Agent 能调用一个手机 MCP Tool。
6. Agent 能收到真实工具返回结果。

## 交付物

- src/agent/
- 模型配置文档。
- Pi Core 集成报告。
- 工具调用测试。

完成后停止。