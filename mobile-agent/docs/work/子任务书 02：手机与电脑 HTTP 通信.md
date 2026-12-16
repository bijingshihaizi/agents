# 子任务书 02：手机与电脑 HTTP 通信

## 任务目标

实现 Windows 电脑端 Node.js 服务与 Android Auto.js 6 之间的双向通信。

## 工作内容

电脑端：
1. 启动 HTTP 服务。
2. 提供健康检查接口。
3. 提供设备注册接口。
4. 提供任务获取接口。
5. 提供执行结果回传接口。

手机端：
1. 使用 Auto.js 6 发起 HTTP 请求。
2. 定期向电脑请求待执行任务。
3. 接收任务并解析 JSON。
4. 将执行结果 POST 回电脑。
5. 发生网络错误时进行重试。

## 建议接口

- GET /health
- POST /api/devices/register
- POST /api/devices/heartbeat
- GET /api/tasks/next
- POST /api/tasks/:taskId/result

## 通信协议

统一 JSON 格式。

每个任务至少包含：

- taskId
- deviceId
- action
- params
- createdAt
- timeoutMs

每个执行结果至少包含：

- taskId
- success
- result
- error
- startedAt
- finishedAt

## 约束

- 手机主动连接电脑。
- 电脑服务监听地址和端口必须可配置。
- 不允许硬编码电脑 IP。
- 必须设置 HTTP 请求超时。
- 不允许无限重试。
- 必须防止同一任务被重复执行。
- Auto.js 6 的 HTTP API 必须在实机验证。
- 不得使用模拟手机返回值代替实测。

## 验收标准

1. 电脑服务能够启动。
2. 手机可以成功请求 /health。
3. 手机可以注册设备。
4. 电脑可以向手机分配一个测试任务。
5. 手机能够回传测试任务结果。
6. 电脑能够正确识别任务完成状态。
7. 电脑与手机断网后能够恢复通信。

## 交付物

- src/bridge/
- phone-runtime/bridge.js
- docs/02-phone-bridge-test.md

完成后停止。