---
description: "薄 [A2A v1.0](https://a2a-protocol.org/) 适配器，面向 [Astra Harness](https://github.com/deepseek-ai/deepseek-harness) 智能体：一个规范干净的服务器让其他智能体调用本智能体、一座出站桥让它调用它们，外加一个 WebUI 设置面板。"
kind: "package-reference"
---

# astra-dsh-a2a

[English](README.md) | 中文

## 概述

薄 [A2A v1.0](https://a2a-protocol.org/) 适配器，面向 [Astra Harness](https://github.com/deepseek-ai/deepseek-harness) 智能体：一个规范干净的服务器让其他智能体调用本智能体、一座出站桥让它调用它们，外加一个 WebUI 设置面板。会话映射、创建与 prompt 归本发行版的 `astra-dsh-protocol-host` 包所有；本包拥有线上协议、任务记录与推送 webhook。依据规范撰写，而非从既有插件 fork。

## 目录

- 它做什么
- 要求
- 安装
- 最小配置
- 开发
- 许可证

## 它做什么

| 能力 | 细节 |
|:--|:--|
| 入站 A2A 服务器 | `SendMessage`、`SendStreamingMessage`（SSE）、`GetTask`、`ListTasks`、`CancelTask`、`GetExtendedAgentCard`；AgentCard 在 `/.well-known/agent-card.json` |
| 出站桥 | 每个对端技能一个工具（`a2a_call` 风格），经 AgentCard 发现对端 |
| 持久任务 | 任务记录在重启后存活；在途任务被调和为带明确原因的 `FAILED`，而不是凭空消失 |
| 推送通知 | 调用者注册的 webhook（`pushNotificationConfig`）收到每个终态转移，包括重启调和 |
| 会话映射 | 一个 A2A `contextId` ⇔ 一个 harness 会话（`a2a-<contextId>`），归入 `A2A Sessions` 工作区 |
| WebUI 面板 | 列出对端与入站状态的设置页 |

## 要求

- Astra Harness `0.2.x`
- Node.js 20+（使用全局 `fetch`、`AbortSignal.timeout`）
- 开发用 pnpm

## 安装

```bash
# host half (server + outbound tools)
dsh plugin --profile <profile> add /path/to/astra-dsh-a2a

# the profile patch owns registration (the bundle patch ships empty `[]`)
# add `- id: astra-a2a` with your config, then restart the profile
dsh --profile <profile> --dump-config | grep -A3 'id: astra-a2a'
```

完整配置参考：[`docs/configuration.md`](docs/configuration.md)。部署与排障：[`docs/operations.md`](docs/operations.md)。

## 最小配置

```yaml
- id: astra-a2a
  name: astra-dsh-a2a
  inject:
    - webServer
    - agents
    - agentDefaultModel
    - agentPresets
    - workspaceRegistry      # optional: groups A2A sessions into a workspace
  config:
    enabled: true
    advertiseUrl: http://orch.example.internal:9901
    agentPreset: default
```

## 开发

```bash
pnpm install
pnpm build          # tsc → lib/
pnpm typecheck
```

**客户端半边**（WebUI 面板）由 harness 自己的客户端打包器打包，这要求源码位于 dsh checkout 之内：

```bash
DSH_SRC=/path/to/dsh ./scripts/build-client.sh
```

模块地图见 [`docs/architecture.md`](docs/architecture.md)。

## 许可证

MIT —— 见 `LICENSE`。

## 开发备注

用本仓库的标准工作流构建与测试（`npm run build`、`npm test`）；循环流程见 AGENTS.md。

## 模型体验

间接地，经由宿主为对端技能注册的 a2a_call 工具；本包拥有它们的线上协议，而非其提示词表面。

#### KV Cache 效应

工具结果与任何其他工具输出一样追加到调用者的会话中，因此它延长可复用前缀，而不改写更早的请求令牌。


## 已知限制与延后工作

- **没有智能体目录服务** — 对端来自配置，所以新增一个对端是改配置，而不是做查找。
- **实现覆盖 A2A v1.0** — 流式、任务与推送覆盖本包撰写时依据的规范；扩展随规范一起到来。
