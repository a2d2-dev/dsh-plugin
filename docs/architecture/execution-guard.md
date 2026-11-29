# 对话执行、调度侧准入与工具授权

## 背景

#376 的生产日志（2097 个会话、21,435 个 `turn/end`）显示 `blocked` 14,825 次（69.2%），其中 99.68% 没有模型步骤，93.2% 是重复投递同一条消息。

根因不在模型，而在 DSH 的准入契约：`agent/pre-step` 的 claim 已把消息从 durable inbox 取出；返回 `{ kind: 'reject' }` 后，该消息按契约永久结束，既不会重投，也没有 unclaim API。任何插件都不可能在 pre-step 内安全地执行“暂不处理、稍后再投”的业务策略。旧实现又用 `agent/turn-stopping` + `agent.steer()` 补偿，进一步制造空轮和消息丢失。

## 目标与范围

- 删除 A²D² 在 `agent/pre-step` 内的业务门禁、inbox 写和 pre-step reject。
- 删除 `agent/turn-stopping` 纠正与 `agent.steer()` 催促。
- 准入保留为调度侧 API；业务授权留在工具调用层。
- 不再有 `turn/end blocked`，不再有被 reject 后丢失的 claimed 消息。

非目标：事件表、调度器、对账器、run token（Phase 1）；不修改 DSH 宿主；不改生产 profile。

## 架构

| 位置 | 职责 | 数据归属 |
| --- | --- | --- |
| `work-execution/dsh-host.ts` | 保存 admission 策略；`admit()` 只做调度判断；不做 pre-step 过滤；维护窄范围工具限制 | DSH 会话、Work DAO |
| `work.ts` | 调度器状态与业务准入（owner、epoch、完成、暂停、等待、接续）；交付与唤醒 | 原 Work DAO 的 Execution |
| `work-execution/tools.ts` | 工具调用时校验当前 Session、协调者身份、epoch 和等待证据 | 原 Execution.control |
| `work-execution/guard.ts` | 只保留结构化等待 `WorkYield` | 无独立存储 |

### `admit()` 契约

```ts
admit(sessionId: string, messages?: readonly NativeWorkMessage[]): Promise<WorkAdmission | undefined>
```

- `undefined`：Session 不在 A²D² 的执行范围内，准入不适用。
- `true` / `false`：当前调度是否允许该输入/继续。
- `MaintenanceAdmission`：精确的接续维护步骤（material/collect/receive/settle）。
- 不 claim、不改 inbox、不唤醒 Agent。它可以持久化准入/恢复决定（例如记录自动输入或标记 resume），但交付和唤醒仍由调度器执行。调用方必须在投递前自行决定是否交付。
- 没有生产调用方时它就是显式 API；Phase 1 的调度器会使用它。不要把它重新挂回 pre-step。

### 消息与授权

- DSH claim 后的消息一律进入模型轮次；A²D² 不再拒绝或改写 claimed 消息。
- 业务动作仍由工具层授权：`work_control` 校验当前协调者、epoch、控制状态和结构化等待；已完成、暂停、等待、历史会话和交接维护不会被工具越权推进。
- 接续维护使用 `tools.guard`：由 `deliver()` 交付的精确 `a2d2-work-maintenance` 请求只允许对应维护工具（material → `work_continuation_material`，receive → `work_continuation_received`，collect → `job_output`）。同一轮若交付了业务输入，则解除该窄范围限制。它只限制工具，不拒绝输入。
- `work_control wait` 的 `yield_reason`、`checked_facts`、`wake_condition` 校验与 `internal` / 未核实 executor 的拒绝保持不变，且不再受已废弃的 `executionGuard` 开关影响。

## 已废弃配置

`a2d2-work` 仍接受 `executionGuard` 与 `guardMaxCorrections` 以兼容既有 profile，但两者已是 no-op；启用时加载日志会输出一次弃用警告。`task.execution.executionGuard` 字段只为读取旧快照保留，不再增长。

## 验证

```sh
pnpm typecheck
pnpm test
pnpm build
```

静态回归在 `tests/no-in-loop-gate.spec.ts`：

- 扫描 `src/`（排除 legacy disabled 的 `src/task-runtime/**`）。
- 断言没有 pre-step / turn-stopping 注册、没有 `kind: 'reject'`、没有任何原生 inbox 写（`remove/splice/clear`）。
- `sealInput()` 以只读日志位置确定 source intake 边界：新 seal 取当前日志 head + 1，调用方把该 seq 持久化到 continuation operation；旧的 marker 只读复用。崩溃发生在保存前时会保守前移边界，不丢 payload，也不写 inbox。

## 相关记录

- 历史实现见 #309、#312、#315、#320、#341；这些行为已被 #376 Phase 0 替换，不能按旧文档期待 steer 或 blocked 轮次。
- `admit()` 必须保持“不唤醒、不 claim”；#365、#333 的锁边界仍适用于其内部 DAO 写入。
