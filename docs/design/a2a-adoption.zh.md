# A2A 采纳 Protocol Host — 设计

状态：已采纳的设计（实现待落地）
范围：`astra-dsh-a2a` 如何成为 `astra-dsh-protocol-host` 之上的薄 A2A 适配
器；哪些保留、哪些迁移、迁移需要 Host 契约做哪些修订。线协议与模块清单在
本文描述；宿主边界见 astra-harness 仓的 `docs/design/protocol-host.md`。

## 基线

按下述顺序采纳；冲突时靠前者获胜：

1. A2A 外部协议规范（线格式、任务状态、AgentCard）；
2. 宿主能力需求（DSH 编排者必须向对端暴露什么）；
3. 星座蓝图（对端发现、身份）；
4. 现有实现，仅作参考——不存在上游官方包，因此这里没有任何对旧实现的
   兼容承诺。

## 模块映射

| 模块 | 判定 | 说明 |
|:--|:--|:--|
| `protocol.ts` | 保留 | A2A 线格式与任务状态 |
| `card.ts` | 保留 | AgentCard 组装 |
| `server.ts` | 保留 | 入站 HTTP/SSE 传输 |
| `inbound-auth.ts` | 保留 | 三档入站鉴权（off/loopback/key） |
| `client.ts` | 保留 | 出站对端客户端 |
| `tools.ts` | 保留 | 每个对端 skill 一个工具 |
| `store.ts` | 保留，修订 | 任务记录增加 `sessionId`（见下） |
| `panel.ts`、`config.ts`、`index.ts` | 保留，重接线 | 设置与挂载适配新执行器 |
| `executor.ts` | **重写** | 会话编排委托给 Host（见下） |
| `service.ts` | 保留 | 出站 `send/stream` 从未触碰会话层 |

## 需要的 Host 契约修订

调研发现宿主契约有两个缺口；两者都是 `astra-dsh-protocol-host` 的 L2 变
更，在本重写之前落地：

1. **`prompt` 返回回合结果。** A2A `SendMessage` 必须以任务结果应答（回复
   文本、终态、产物）。契约从 `Promise<void>` 改为 `Promise<TurnResult>`；
   流式更新仍走原生事件面。
2. **`createSession` 接受会话工厂。** 入站会话需要 preset 挂载、workspace
   cwd 与标题——这些知识属于适配器。工厂由适配器在注册时提供；Host 永远
   不知道 preset 是什么（2026-11-14 决策 A）。

## 执行器重写映射

| 现执行器职责 | 去向 |
|:--|:--|
| `sessionIdForContext` + `handles` 映射 | `host.ensureSession`（持久映射） |
| preset 解析与挂载、cwd 元数据、标题 | 适配器的会话工厂 |
| 默认模型选择 | 会话创建时的 `host.selectModel` |
| `runTurn` / `agent.send` / `whenIdle` / `deriveMessages` | `backend.prompt`（返回回合结果） |
| cancel 分离等待、从不中止 | `host.cancel`；中止语义在 backend 边界决策 |
| 任务记录（`TaskRecord`） | 留在 `store.ts`；每条记录携带 `sessionId` |
| 重启对账（在途 → FAILED 带明确原因） | 留在 `store.ts` + 执行器；webhook 不变 |
| push webhook（`notifyTerminal`） | 留在适配器 |
| 每上下文 disposer 与停机簿记 | 留下（适配器自己的回合队列生命周期留在适配器侧；harness agent 的生命周期归 Host 后端） |

## 行为决策

现有行为快照，逐条显式决策；测试编码的是**决定后的形态**而非历史形态：

| 行为 | 决策 |
|:--|:--|
| 一个 `contextId` ⇒ 一个会话 | 保留 |
| 重启把在途任务结算为 FAILED 并带明确原因 | 保留 |
| 受损记录修复（COMPLETED 无输出 → FAILED） | 保留 |
| 每个终态转换都发 push webhook，含重启对账 | 保留 |
| 阻塞式 send 在 `blockTimeoutMs` 后分离，从不中止 | 保留 |
| 会话标题 = 提示词摘要（40 字符） | 保留 |
| 会话命名 `a2a-<contextId>` | **放弃**——会话 id 来自宿主；映射即身份 |
| 启动时的旧记录修复 | 保留至首个发行版，然后移除 |
| 会话 fork / 持久化删除 | A2A 规范暂无；删除属于宿主契约（`deleteSession`），fork 随 rewind 消费者进入 |

## 存储政策

任务记录存放在插件自有存储（现有 `store.ts`），保留至未来会话清扫器设
计；保留与清理语义由清扫器而非本文定义。

## 迁移路径

1. Host 契约修订落在 `astra-dsh-protocol-host`（文档、测试、代码——一批）。
2. 特征测试：用桩宿主钉住现执行器行为，然后对照 Host 重写 `executor.ts`；
   钉住断言按上表逐行为评审，只保留已决策的行。
3. `panel`/`config` 重接线；`AGENTS.md` 与仓库元数据同批更新。
4. 两个生产编排者的实机切换随 AH v1 bundle 装配进行，不逐组件切换。

## 验收标准

- `pnpm test` 覆盖每一行已决策的行为。
- `executor` 模块除结构化切片外不 import harness 内部包。
- store 的任务记录携带 `sessionId`；重启对账保持显式原因语义。
- 仓库元数据描述的是薄 A2A 适配器，而非会话编排器。
