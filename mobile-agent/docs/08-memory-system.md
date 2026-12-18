# 子任务 08：Memory 记忆系统 — 实现说明 / 数据库结构 / 测试报告

> 技术方案：SQLite + Markdown。第一版不引入向量数据库（子任务书 08 §技术方案）。
> 零新增第三方依赖：使用 Node 22.23.5 内置 `node:sqlite`（`DatabaseSync`）+
> SQLite 3.54.1 内置 FTS5 / JSON1（均在目标 Node 上实测可用，见 §2 环境核验）。

## 1. 模块组成（`src/memory/`）

| 文件 | 职责 |
|------|------|
| `types.ts` | 记忆分类 / 可信度 / 来源 等数据类型与字面量常量 |
| `schema.ts` | SQLite schema（`memories` / `memories_fts`(FTS5) / `memory_meta` + 同步触发器） |
| `store.ts` | `MemoryStore`：写入/查询/更新/删除/按类别检索/相关性检索/上下文注入 + 秘密拦截 |
| `secrets.ts` | 秘密检测（`detectSecrets` + `MemorySecretDetectedError`） |
| `markdown.ts` | Markdown 导入/导出（`memoryToMarkdown` / `markdownToMemory` / `exportToMarkdown` / `importFromMarkdown`） |
| `index.ts` | 公共 API：`openMemoryStore` / `defaultMemoryDbPath` + 再导出 |

Agent 侧集成（对子任务 06/07 的**加法式**扩展，不改动既有行为）：

| 文件 | 变更 |
|------|------|
| `src/agent/memory-integration.ts`（新增） | `memoryContextForTask`（有界相关性记忆块）+ `recordSessionMemory`（任务后写 session 记忆） |
| `src/agent/executor.ts` | `TaskEngineOptions` 增 `memoryStore/memoryCategories/memoryLimit`；执行前注入相关记忆到 system prompt；执行后按 success 写 verified/inferred session 记忆 |
| `src/agent/index.ts` | `MobileAgentOptions` 增同类字段；每个用户回合前注入相关记忆（一条 system 消息） |

## 2. 环境核验（实际执行，非假设）

- `node -v` = **v22.23.5**；`node:sqlite` `DatabaseSync` 可用（CJS/ESM 均通过）。
- SQLite 库版本 **3.54.1**；`PRAGMA journal_mode=WAL` 可用。
- **FTS5 可用**（contentless + 触发器自动同步已实测通过）；**JSON1 `json_each` 可用**（tags 走 JSON 列）。
- `@types/node` 26.6.12 提供 `node:sqlite` 类型，`tsc --noEmit` 通过。
- 所有结论以本仓库目标 Node 实测为准（任务书：API 必须依据实际版本核验）。

## 3. 数据库结构

文件位置：`<dataDir>/memory/memory.db`（默认），可用 `MA_MEMORY_DB` 覆盖。WAL 模式。

### 表 `memories`
| 列 | 类型 | 说明 |
|----|------|------|
| `id` | TEXT PK | UUID（应用生成） |
| `external_id` | TEXT | 稳定外部 id（Markdown 导入/导出键；部分唯一索引） |
| `category` | TEXT | `profile` / `project` / `experience` / `session`（CHECK 约束） |
| `title` | TEXT | 标题（非空） |
| `content` | TEXT | 正文（非空） |
| `tags` | TEXT | JSON 数组字符串（`json_each` 展开查询） |
| `confidence` | TEXT | `verified` / `inferred` / `unverified`（CHECK 约束） |
| `source_kind` | TEXT | `user` / `manual` / `model-inference` / `task-summary` / `import` |
| `source` | TEXT | 来源引用（任务 id / 运行 id / 文件名，自由文本） |
| `version` | INTEGER | 每次 update +1 |
| `created_at` / `updated_at` | INTEGER | 毫秒时间戳 |

索引：`idx_memories_external`(external_id 部分唯一)、`idx_memories_category`、`idx_memories_updated`。

### 表 `memories_fts`（FTS5，contentless `content=''`）
列 `title, content, tags`，`tokenize='unicode61'`（支持 CJK）。由 3 个触发器
（`memories_ai/ad/au`）在 INSERT/DELETE/UPDATE 时自动同步——无需应用层手工维护 FTS。

### 表 `memory_meta`
键值：`schema_version`、`created_at`。

## 4. 记忆分类 / 可信度 / 来源（对应子任务书 §记忆分类、§可信度标识、§来源记录）

- **分类**：`profile`（用户长期偏好）、`project`（项目上下文）、`experience`（已验证操作经验）、`session`（任务历史与摘要）。
- **可信度**：`verified`（用户确认或真实执行证据）、`inferred`（模型推断，未验证）、`unverified`（已记录但未判断）。
  约定：**任务失败/未达成 → `inferred`；成功达成 → `verified`**（`recordSessionMemory`）。
- **来源**：`source_kind` 枚举 + 自由文本 `source`。
- 未经验证的信息一律标为 `inferred`，不会自动升级为高可信经验（总体任务书 §7）。

## 5. 相关性检索（子任务书：必须按任务相关性检索）

`search({ text })`：FTS5 `MATCH`（用户词按空白切分并加引号，避免 FTS 语法注入；多词默认 AND），
限制到最新 `scanLimit` 行（默认 1000，上限 20000），按 FTS `rank` 排序，返回带 `score`。
`retrieveForContext(subQueries)`：每个子查询独立检索 → 按 `id` 去重（保留最优 rank）→ 取前 `limit` 条 →
`renderContextBlock` 渲染为**有界**文本块（单条 ≤500 字符、总量 ≤4000 字符，含截断标记）。

## 6. 对话上下文注入（子任务书：不得把所有历史对话直接注入模型；不相关记忆不大量污染上下文）

- `TaskEngine.execute`：执行前 `memoryContextForTask` 注入 system prompt；**只注入按任务相关性检索出的有界记忆块**，绝不注入全量历史。
- `MobileAgent.send`：每回合前注入一条 system 消息（相关记忆块）；空块不注入（无污染）。
- 块本身有硬上限（§5），保证相关记忆被优先、不相关记忆不被大量灌入。

## 7. 秘密防护（子任务书：不允许将密码/Token 等写入普通记忆）

每个写入路径（`add` / `update` / Markdown 导入）先跑 `detectSecrets`：
命中即抛 `MemorySecretDetectedError`，**不写入**。规则覆盖密码/令牌赋值、
`Bearer`/`sk-`/GitHub/Slack/AWS 令牌、JWT 以及高熵长串（Shannon ≥4.5 且字符类 ≥2）。
该检测是**防护栏而非完备证明**，错误信息只携带规则 id，不回显秘密值。

## 8. 持久化（子任务书验收 1：重启后记忆仍存在）

数据库文件即事实来源；WAL 模式。`dev-memory` 演示脚本：写入 → `close()` → 重新 `open`
同路径 → 记录仍在。测试 `tests/memory-store.test.ts` “restart persistence” 用例覆盖。

## 9. 测试报告（全部实际执行，本机 Node v22.23.5）

| 命令 | 结果 | 退出码 |
|------|------|--------|
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 | 0 |
| `npm test`（全量） | **156/156 通过**（较 07 的 117 新增：memory-store 33 + memory-agent 6 = 39） | 0 |
| `npx vitest run tests/memory-store.test.ts` | **33/33 通过** | 0 |
| `npx vitest run tests/memory-agent.test.ts` | **6/6 通过** | 0 |
| `npx tsx scripts/dev-memory.ts`（`memory:demo`） | `ALL OK`（持久化/相关性/上下文有界/秘密拒绝/Markdown 往返） | 0 |

### 验收标准对照（子任务书 08 §验收标准）
| 验收项 | 状态 | 证据 |
|--------|------|------|
| 1. 重启程序后记忆仍然存在 | **PASS（代码）** | `memory-store.test.ts` “restart persistence”（close+reopen 同一 db 文件，记录仍在）+ `dev-memory` 实测 |
| 2. 能查询指定类别记忆 | **PASS（代码）** | `list({category})` / `list({categories})` / `count({category})` 用例全过 |
| 3. 能修改和删除记忆 | **PASS（代码）** | `update`（version+1、updatedAt、external_id）/ `delete`（返回 true/false、二次删除 no-op）用例 |
| 4. Agent 能读取与当前任务相关的记忆 | **PASS（代码）** | `memory-agent.test.ts`：TaskEngine 注入相关记忆 + 记录 session；MobileAgent 每回合注入；`search`/`retrieveForContext` 相关性排序用例 |
| 5. 不相关记忆不会大量污染上下文 | **PASS（代码）** | “context block bounded” 用例：100 条记忆时注入块 ≤4000 字符、条数受 `limit` 约束；空/无匹配块为 `""` |

### 额外约束落实
- 未把全量历史对话注入模型（有界相关性注入，§6）—— **PASS（代码）**
- 按任务相关性检索（FTS5 rank，§5）—— **PASS（代码）**
- 未验证信息标 `inferred`（§4）—— **PASS（代码，`recordSessionMemory` + 测试）**
- 用户可要求删除的记忆支持删除（`delete`，§3）—— **PASS（代码）**
- 秘密不写入普通记忆（§7）—— **PASS（代码，`MemoryStore.add/update`/Markdown 导入 三处拒绝 + 测试）**

## 10. 边界与已知限制（诚实记录，非完成声明）

- 第一版**无向量检索**：相关性依赖 FTS5 词面匹配；纯中文自由文本 query 命中依赖
  记忆体/标签中是否含相同汉字串。`unicode61` 分词对 CJK 是“整词/子串”行为，
  中文语义相关性有限——这是 v1 设计取舍（任务书明确第一版不引向量库）。
  `retrieveForContext` 用“多子查询分别检索再并集”缓解单一 query 的 AND 失配。
- 秘密检测是规则/熵启发式，**非完备**；不应把“未命中”当作“绝无秘密”。
- `scanLimit` 限制相关性检索只看最新 N 行（默认 1000）；极老但仍高度相关的记忆
  可能不被命中（v1 取舍，可用 `search({ scanLimit })` 调大）。
- 本任务为**纯代码/单测/结构层**验证；记忆系统本身不依赖手机实机，故无 PENDING
  DEVICE TEST。与手机实机相关的部分（Agent 在真机上读取记忆再操作）沿用子任务 06/07
  已通过的实机链路，记忆注入是 prompt 侧的纯文本增量，不影响实机工具链路。