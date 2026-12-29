# 一键静默整理：第一步只读盘点清单

> 归档号：20261204-v75 ｜ 状态：第 1 步完成，等确认后再做第 2 步
> 盘点时间：2026-12-04 10:30（Asia/Shanghai）
> 数据源：`%USERPROFILE%\.dsh\storages\run2skill_v2.json`（只读，未写入任何字段）
> 本步骤 **零 LLM 调用、零写库**，数字全部来自真实读库，可复算。

---

## 1. 结论先说

1. **这个方案可行**，而且不需要重写检测链路 —— `requestSynthesis()`、`manualSynthesisRequest`、`allowManualRequest` 已经存在，缺的只是一层「编排」。
2. **但「续点再跑」现在只实现了一半**：观测层有续点（`IncompleteCaptureRetrier`），失败批次层没有续点。失败批次会把 Turn 直接吞掉（详见第 4 节），这是必须先补的缺口。
3. **真正的可整理量比想象中小得多**：670 条观测里，只有 **127 个 Turn 有真人文本**，157 个会话是纯工具调用、根本没有可学的经验。
4. **代价可控**：全量补跑只需 **38 次模型调用**，不是之前担心的 130 次。因为按「同一会话内 5 Turn 一批」聚合，而不是按全局 5 Turn 切。

---

## 2. 盘点核心数字

### 2.1 总量

| 指标 | 数值 | 说明 |
|---|---|---|
| 观测总数 | 670 | `turn_observations` 表 |
| 有观测的会话 | 178 | |
| **有真人文本的会话** | **21** | 其余 157 个是纯工具调用，无经验可学 |
| **有真人文本的 Turn** | **127** | 真正能作为学习证据的只有这些 |
| 真人文本总字符 | 5,781 | 平均每 Turn 45 字符，很轻 |
| 现有批次 | 574 | `session_batches` 表 |
| 现有经验主题 | 36 | `experience_intents` 表 |
| 不同 behaviorSignature | 36 | 无重复签名（说明没有产生堆叠冗余） |

### 2.2 127 个真人 Turn 的去向（关键表）

| 归属 | 数量 | 含义 |
|---|---|---|
| 已被批次成功处理 | **89** | 真正的成果，不能重跑 |
| **被失败批次消耗** | **20** | 已被游标推过，现有逻辑**无法重跑** |
| 尚未进入任何批次 | **18** | 还没轮到，正常等待中 |

> 这张表直接回答了「续点再跑」：89 个确实存住了，18 个还在队列里，**20 个是真丢的**。

### 2.3 失败批次构成（456 个 NEEDS_ATTENTION）

| 失败码 | 批次数 | 吞掉 Turn | 其中真人 Turn | 可重试性 |
|---|---|---|---|---|
| `ROUTE_UNAVAILABLE` | 421 | 424 | 0 | **可复用**（`session-batch-coordinator.ts:540` 有分支） |
| `INVALID_DETECTOR_OUTPUT` | 26 | 30 | 14 | 终态，需新增重试入口 |
| `DETECTOR_COMMIT_FAILED` | 5 | 5 | 3 | 终态，需新增重试入口 |
| `MODEL_STREAM_FAILED` | 3 | 3 | 2 | 终态，需新增重试入口 |
| `MODEL_TIMEOUT` | 1 | 1 | 1 | 终态，需新增重试入口 |

`ROUTE_UNAVAILABLE` 占 92%，但**全部集中在 2026-11-15 ~ 11-26**（按天：11-15 有 249、11-24 有 141、11-25 有 28、11-26 有 3），是早期路由未配置时期的产物，且其中 **0 个含真人文本、0 个有完整基线** —— 这批属于历史包袱，不是当前缺陷。

**真正需要抢救的是 35 个非路由失败批次，共吞掉 20 个真人 Turn。**

---

## 3. 代价：38 次模型调用，不是 130 次

之前担心的「130 次」是按全局 5 Turn 一刀切算的。按**同一会话内** 5 Turn 一批聚合，实际是：

| 指标 | 数值 |
|---|---|
| 涉及会话 | 21 |
| 需 LLM 调用 | **38** |
| 平均批大小 | 3.3 个真人 Turn |

Turn 最多的前 6 个会话：

| 会话 | 真人 Turn | 需批次 | 字符 |
|---|---|---|---|
| `sl_39e642268…` | 32 | 7 | 1,580 |
| `sl_d2f14973e…` | 21 | 5 | 801 |
| `sl_2b71db1c5…` | 14 | 3 | 797 |
| `sl_c21d94ca7…` | 14 | 3 | 615 |
| `sl_43a0d591f…` | 8 | 2 | 463 |
| `sl_c4b14f932…` | 7 | 2 | 557 |

输入侧极轻（5,781 字符总量），瓶颈只在**调用次数**（38 次），不存在 token 压力。

---

## 4. 为什么「续点」现在只做了一半

### 4.1 已有的一半

- **观测层有续点**：`src/application/capture/incomplete-capture-retrier.ts` 的 `IncompleteCaptureRetrier.retryBatch()`（`INCOMPLETE_CAPTURE_RETRY_BATCH = 64`），会重扫 `scanStatus !== 'COMPLETE'` 的工作项。但它只管「日志还没读完」，不管「批次已经判失败」。
- **路由失败可复用**：`src/application/batch/session-batch-coordinator.ts:540` —— 仅当 `state === 'NEEDS_ATTENTION' && routeSnapshot.failureCode === 'ROUTE_UNAVAILABLE'` 时，会直接返回已有批次并重试。

### 4.2 缺的一半（这就是要补的）

`src/application/detection/batch-detector-worker.ts:625-660` 的 `#commitAttention()`：

```ts
const terminal = await this.#batches.update(claimed.batch.batchId, latest => {
  this.#assertClaim(latest, claimed)
  return SessionBatchV2Schema.parse({
    ...latest,
    detector: {
      result: 'NEEDS_ATTENTION',
      failureCode,
      calls: [{ ...latest.detector.calls[0]!, outcome, failureCode }],
      intentIds: [],
      ...
    },
    state: 'NEEDS_ATTENTION',
  })
})
await this.#discardStagedIntents(terminal.batchId)
await this.#advanceCursor(terminal)   // ← 问题在这一行
```

`#advanceCursor()`（同文件 `763-790`）把 `detectedThroughTurnEndSeq` 推到 `batch.lastTurnEndSeq`。**游标一旦推过去，这些 Turn 就再也不会被任何新批次选中** —— 效果等同于丢弃。

于是形成今天的局面：

```
127 个真人 Turn  →  89 已存住  /  20 被吞掉且不可恢复  /  18 还在等
```

注意：`#discardStagedIntents()` 还会把已暂存的结果一并丢掉，所以失败即全灭，没有部分保留。

---

## 5. 静默整理为什么能绕开这些问题

| 现存痛点 | 静默整理模式下 |
|---|---|
| 日志在增长，需反复校验前缀、重读 seq 0 | 全部停止写入，一次读取即正确 |
| 批次冻结后用户继续说话，导致结论作废（v1.39.0 刚修） | 用户已全部停止，不再发生 |
| 静默闸栏校验 `activityRevision` 对不上，导致回退等待 | 活动已停，一次通过 |
| 校验期间会话 revision 变化，触发 `SESSION_CHANGED_DURING_CHECK` | 不再变化 |
| 观测窗口重建失败（`SESSION_WINDOW_INCOMPLETE`） | 窗口不再移动，脆弱度大幅下降 |

**唯一绕不开的是「基线」语义**：基线原意是「这轮经验发生时，技能清单长什么样」。事后整理时该时刻已过。解决办法是把基线明确标记为**「回溯整理专用」**，不冒充「回合前快照」，语义即可成立 —— 这一点必须写进实现，不能含糊。

---

## 6. 建议的第 2 步实现范围

### 6.1 必须做的三件事

1. **失败批次重试入口**：给 `NEEDS_ATTENTION` 批次一个显式 `retryFailedBatches()`，重跑前把 `calls` 里旧的失败记录保留为历史（追加而非覆盖），避免「重试后无法追溯原失败原因」。
2. **游标回退能力**：单靠重试批次不够 —— 已被 `#advanceCursor` 推过的 20 个真人 Turn 需要能看到。建议**不改游标语义**，而是让重试批次直接携带原 `observationManifest` 重跑（manifest 已完整存着，不需要重新读日志），这样既不动游标也能救回。
3. **一键入口**：准备按钮 → 等待全部会话静默（`sessionIdleMs = 30 分钟`）→ 逐会话 `requestSynthesis()` → 进度条 → 汇总。

### 6.2 可以不做

- 不重写检测链路（复用 `requestSynthesis`）。
- 不动 `ROUTE_UNAVAILABLE` 的 421 个历史批次（无真人文本、无完整基线，跑也是空转）。
- 不改观测层续点（已经工作正常）。

### 6.3 必须先说清的风险

- **38 次调用是串行还是并发**：并发需限流（本机规则 g24），建议并发 2~3，带指数退避。
- **中途失败怎么办**：这是用户最关心的「续点」。建议**每批独立提交**，失败只影响该批，已成功的不重跑 —— 即天然续点。
- **基线标记**：必须显式标注为回溯整理，否则会污染「回合前快照」的语义。

---

## 7. 待确认

按规则 g18（先出规划再编码），第 2 步动手前需要你确认：

1. **范围**：只救那 20 个被吞的真人 Turn + 18 个待处理的，还是把 421 个 `ROUTE_UNAVAILABLE` 历史批次也一起重跑？
   - 建议：只做前者。后者无真人文本，重跑必然空转 421 次。
2. **并发**：38 次调用用几路并发？（建议 2~3，带退避）
3. **基线语义**：接受「回溯整理专用」这个标记方式吗？

确认后我再动 `src/`。
