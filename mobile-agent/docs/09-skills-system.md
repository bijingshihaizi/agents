# 子任务 09：Skills 技能系统 — 交付文档

> 版本：0.9.0 | 交付日期：2026-12-18

## 1. 模块概览

| 文件 | 职责 |
|------|------|
| `src/skills/types.ts` | `Skill` / `ParsedSkill` / `SkillExecutionRecord` / `SkillStatus` 数据类型 |
| `src/skills/parser.ts` | Markdown + frontmatter 扫描器（工作项 1–2）；容错解析，unknownTools 告警 |
| `src/skills/store.ts` | `SkillStore`：加载 / 检索（工作项 3–4）/ 按任务注入（工作项 5）/ 执行过程记录（工作项 6）；有界、相关性排序；渲染 advisory block |
| `src/skills/index.ts` | 公共 API + `openSkillStore(config)` + `defaultSkillsDir(config)` |
| `skills/browser/SKILL.md` | 示例：打开 HUAWEI 浏览器并搜索（**verified**，V7#2 证据） |
| `skills/app-navigation/SKILL.md` | 示例：打开设置并确认前台（**verified**，V6#2 / V7#1 证据） |
| `skills/common/SKILL.md` | 示例：先检查再操作（**unverified**，方法论原则） |

### Agent 集成（加法，无行为变化）
- `TaskEngine`（`src/agent/executor.ts`）：新增可选 `skillStore` + `skillLimit`；在 memory block 后注入有界 skill block；运行后记录 skill 执行过程（工作项 6）；`TaskExecutionResult.injectedSkills` 列出实际注入的 skill id。
- `MobileAgent`（`src/agent/index.ts`）：新增可选 `skillStore` + `skillLimit`；每轮对话注入有界、相关性排序的 advisory skill block；空 catalog / 无相关性 => 不追加（无上下文污染）。
- 两者均保持子任务 08 行为字节不变：不配置 `skillStore` 时 prompt 与 08 完全相同。

### 关键约束（对照子任务书）
| 约束 | 实现方式 |
|------|---------|
| Skill 不得直接绕过 MCP 操作手机 | Skill 是纯 advisory 文本；phone_* 工具调用仍走 MCP → BridgeTaskExecutor → BridgeStore → 手机 |
| Skill 不能代替权限检查 | `TaskEngine` 的 `beforeToolCall` 授权门（高风险 tool 暂停）完全独立于 skill 注入 |
| Skill 不得将未验证的经验写成确定事实 | 每个 skill 有 `status`（verified/unverified）；渲染块显式标注 `[verified]` / `[unverified]`；unverified 是诚实默认值 |
| 不得一次性将所有 Skill 全部注入模型 | `retrievalForTask` 有界（默认 5，最大 20）+ 相关性排序；block 总长 ≤ 6000 字符；无相关性 => 返回空串 |

## 2. 新增配置

| 环境变量 | 默认值 | 说明 |
|---------|--------|------|
| `MA_SKILLS_DIR` | `<projectRoot>/skills` | Skills 目录路径（subtask 09） |

## 3. 新增 npm 脚本

| 脚本 | 说明 |
|------|------|
| `npm run skills:demo` | 扫描 skills/ + 检索 + 渲染 + 执行过程记录（纯代码层，无手机依赖） |
| `npm run test:skills` | 同 skills:demo（验收别名） |
| `dev:task --skills` | 运行时加载 skill store 注入 prompt（opt-in；默认关闭，不改变 07/08 行为） |

## 4. 测试

### 单元测试（全部实际执行 2026-12-18）
| 测试文件 | 用例数 | 结果 |
|---------|--------|------|
| `tests/skills-parser.test.ts` | 9 | PASS |
| `tests/skills-store.test.ts` | 7 | PASS |
| `tests/skills-agent.test.ts` | 10 | PASS |
| **全量回归 `npm test`** | **182** | **PASS（较 08 的 156 新增 26）** |

### 实机测试
| 编号 | 调用点 | 状态 |
|------|--------|------|
| V9#1 | `npm run skills:demo`（纯代码层，无手机依赖） | **PASS（2026-12-18 实跑）** |
| V9#2 | `npm run dev:task --skills`（skill 注入 + 真实手机工具调用） | **PENDING DEVICE TEST**（需手机在线） |

> 子任务 09 验收标准「创建至少两个真实可用的 Skill，并通过 Agent 完成对应任务」：
> - 代码层：3 个 skill（2 verified + 1 unverified）+ 有界注入 + 执行过程记录 = 全部单测 PASS。
> - 实机层：`dev:task --skills` 需手机在线跑 `npm run dev:task --task="打开设置" --plan --skills` 闭环，
>   当前手机离线，如实标记 **PENDING DEVICE TEST**，不虚报完成。

## 5. 交付物清单

| 交付物 | 路径 |
|--------|------|
| Skills 模块 | `src/skills/`（types.ts / parser.ts / store.ts / index.ts） |
| 示例 Skills | `skills/browser/SKILL.md`、`skills/app-navigation/SKILL.md`、`skills/common/SKILL.md` |
| Skills 格式文档 | 本文档 + `skills/*/SKILL.md` 自说明 |
| 测试报告 | `tests/skills-{parser,store,agent}.test.ts`（26 用例）+ 全量 182/182 |
| 验收脚本 | `scripts/dev-skills.ts`（`npm run skills:demo`） |
| dev-task 扩展 | `scripts/dev-task.ts`（`--skills` opt-in 标志） |
| 状态更新 | `docs/PROJECT_STATUS.md`（子任务 09 段落） |
| 版本 | `package.json` 0.8.0 → 0.9.0 |
