# A2A 适配器运行于 Protocol Host 之上

状态：已实现
范围：`astra-dsh-a2a` 如何作为 `astra-dsh-protocol-host` 之上的薄适配器向
A2A 对端提供服务。线协议与模块清单在本文描述；宿主边界见 astra-harness
仓的 `docs/design/protocol-host.md`。

## 基线

按下述顺序判定；冲突时靠前者获胜：

1. A2A 外部协议规范（线格式、任务状态、AgentCard）；
2. 宿主能力需求（DSH 编排者必须向对端暴露什么）；
3. 星座蓝图（对端发现、身份）；
4. 本包此前的实现，仅作参考——不存在上游官方包，因此这里没有任何对旧实现
   的兼容承诺。

## 分工

适配器承载只属于 A2A 的部分：线格式、任务记录、重启对账、push webhook、
阻塞预算、每上下文回合队列，以及入站会话所需的创建载荷。Protocol Host
承载会话层：身份、映射、创建、模型选择、提示、取消、拆卸。宿主永远不知道
preset 或 context id 是什么；适配器永远不持有会话表。

## 模块清单

| 模块 | 角色 |
|:--|:--|
| `protocol.ts` | A2A 线格式与任务状态 |
| `card.ts` | AgentCard 组装 |
| `server.ts` | 入站 HTTP/SSE 传输 |
| `inbound-auth.ts` | 三档入站鉴权（off/loopback/key） |
| `client.ts` | 出站对端客户端 |
| `tools.ts` | 每个对端 skill 一个工具 |
| `store.ts` | 任务记录，每条携带 Host 映射的 `sessionId` |
| `panel.ts`、`config.ts`、`index.ts` | 设置与挂载；`index.ts` 组装每次创建的载荷 |
| `executor.ts` | 基于 Host 的入站编排 |
| `service.ts` | 出站 `send`/`stream`；从不触碰会话层 |

## Host 契约

两项决定界定了适配器对 Host 的依赖：

1. **`prompt` 返回回合结果。** A2A `SendMessage` 以任务结果应答（回复文本、
   终态、产物），契约因此是 `Promise<TurnResult>`；流式更新仍走原生事件面。
2. **创建载荷随 `ensureSession` 传入。** 入站会话需要 preset 挂载、workspace
   cwd、模型与标题——这些知识属于适配器。它作为第三个参数传入，Host 仅在
   映射不存在时采用；恢复会话时忽略。Host 转发该载荷而不解释它。

两者都是适配器内声明的结构化切片（`ProtocolHostLike`、`TurnResultLike`）；
适配器不导入任何宿主代码。

## 执行器如何落在 Host 上

| 职责 | 机制 |
|:--|:--|
| context id → 会话 | `host.ensureSession`——持久映射即身份；适配器侧没有句柄表 |
| preset 解析与挂载、cwd、workspace、标题 | 适配器传给 `ensureSession` 的载荷；Host 仅在创建时采用 |
| 默认模型 | 载荷中的 `agentOptions`，取自 `agentDefaultModel.currentSelection()` |
| 回合执行 | `host.prompt`；结果的 `state` 与 `replyText` 成为任务结果 |
| 取消 | `host.cancel`；阻塞式 send 只分离等待，从不中止回合 |
| 任务记录（`TaskRecord`） | `store.ts`，每条携带 `sessionId` |
| 重启对账（在途 → FAILED 带明确原因） | `store.ts` + 执行器；webhook 不变 |
| push webhook（`notifyTerminal`） | 适配器，在每次终态转换时发出 |
| 每上下文 disposer 与停机簿记 | 适配器的回合队列生命周期；harness agent 的生命周期归 Host 后端 |
| 会话拆卸 | `host.closeSession` / `host.deleteSession` |

## 行为

逐条显式决策；测试编码的是决定后的形态，而非历史形态：

| 行为 | 决策 |
|:--|:--|
| 一个 `contextId` ⇒ 一个会话 | 保留 |
| 重启把在途任务结算为 FAILED 并带明确原因 | 保留 |
| 受损记录修复（COMPLETED 无输出 → FAILED） | 保留 |
| 每个终态转换都发 push webhook，含重启对账 | 保留 |
| 阻塞式 send 在 `blockTimeoutMs` 后分离，从不中止 | 保留 |
| 会话标题 = 提示词摘要（40 字符） | 保留 |
| 适配器自选会话 id（`a2a-<contextId>`） | 放弃——会话 id 来自宿主；映射即身份 |
| 启动时的旧记录修复 | 保留至首个发行版，然后移除 |
| 会话 fork / 持久化删除 | A2A 规范暂无；删除属于宿主契约（`deleteSession`），fork 随 rewind 消费者进入 |

## 存储政策

任务记录存放在插件自有存储（`store.ts`）；会话映射存放在 Host。任务记录的
保留语义随未来的会话清扫器决定——那属于清扫器，不属于本文。

## 非目标（v1）

- 经 A2A 的会话 fork；线协议没有对应方法。
- 工厂默认选择之外的对端级模型覆盖。
- 两个生产编排者的实机切换：随 AH v1 bundle 装配进行，不逐组件切换。

## 验收标准

- `pnpm test` 覆盖每一行已决策的行为。
- `executor` 不 import harness 内部包；Host 与其结果都是结构化切片。
- store 的任务记录携带 `sessionId`；重启对账保持显式原因语义。
- 仓库元数据描述的是薄 A2A 适配器，而非会话编排器。
