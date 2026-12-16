# 子任务书 09：Skills 技能系统

## 任务目标

建立可以扩展的 Skill 技能系统，让 Agent 能够复用经过验证的操作流程。

## 技术方案

Markdown Skills。

## 目录结构

```text
skills/
├── browser/
│   └── SKILL.md
├── app-navigation/
│   └── SKILL.md
└── common/
    └── SKILL.md
```

## 每个 Skill 必须包含

- name
- description
- 使用场景
- 前置条件
- 所需工具
- 操作步骤
- 成功判断
- 失败处理
- 风险说明

## 工作内容

1. Skills 文件扫描。
2. Skills 元数据读取。
3. Skills 加载。
4. Skills 检索。
5. 按任务注入相关 Skill。
6. Skill 执行过程记录。

## 约束

- Skill 不得直接绕过 MCP 操作手机。
- Skill 不能代替权限检查。
- Skill 不得将未经验证的经验写成确定事实。
- 不得一次性将所有 Skill 全部注入模型。

## 验收标准

创建至少两个真实可用的 Skill，并通过 Agent 完成对应任务。

## 交付物

- src/skills/
- 示例 Skills。
- Skills 格式文档。
- 测试报告。

完成后停止。