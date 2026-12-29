# 一键静默整理 · 第二步实现设计

> 承接：issue-188-one-key-silent-synthesis.md（第一步盘点清单）
> 版本目标：v1.40.0
> 状态：设计定稿，待实现

---

## 1. 一句话

在现有增量链路之外，新增一条**独立的回溯整理通道**：等全部会话静默 → 用当时的真实清单刷新基线 → 按会话逐批重跑失败批次 → 汇总成 Skill 提案。**不替换、不破坏现有链路。**

---

## 2. 三个已确认的约束（来自真实代码与数据）

### 2.1 batchId 由 Turn 区间派生，不能"新建批次"

`src/domain/v2/schemas.ts:415-422`：

```ts
export function deriveSessionBatchIdV2(facts: SessionBatchIdentityFactsV2): `batch_${string}` {
  return `batch_${sha256Utf8(canonicalJson({
    sessionLifecycleKey: facts.sessionLifecycleKey,
    firstTurnEndSeq: facts.firstTurnEndSeq,
    lastTurnEndSeq: facts.lastTurnEndSeq,
    detectorPolicyVersion: facts.detectorPolicyVersion,
  }))}`
}
```

Turn 区间相同 → ID 必然相同。所以"重跑"只能把**已有批次**复归为可领取状态，不能另造一条。

### 2.2 回退游标是危险的

19 个待救批次横跨 6 个会话，其中 **15 个不是会话末批**，后面还有已成功的批次。

若回退 `detectedThroughTurnEndSeq`：
- 会让后续已成功批次被重新选中；
- `#advanceCursor` 内的 `Terminal batch conflicts with another active batch` 会直接抛出。

**结论：绝不回退游标。** 重试批次直接携带原 `observationManifest` 重跑（manifest 已完整存着，无需重读日志）。

### 2.3 12 个待救批次基线不完整，必须刷新

| 待救批次 | 数量 |
|---|---|
| 基线完整 | 7 |
| **基线不完整** | **12** |

12 个基线不完整的批次即使重跑，也会在 `src/application/ownership/agent-first-ownership.ts:146` 卡在 `BASELINE_INCOMPLETE`。静默后重新抓基线是唯一解法。

这里本来会撞上一条 schema 硬约束（`schemas.ts:520-522`）：

```ts
if (Date.parse(value.batchManifestBaseline.observedAt) > Date.parse(value.createdAt)) {
  context.addIssue({ code: 'custom', path: ['batchManifestBaseline', 'observedAt'],
    message: 'Batch baseline cannot be observed after the durable batch freeze' })
}
```

**但不需要放宽这条校验。** 关键点是 `deriveSessionBatchIdV2`（`schemas.ts:415-422`）只用了
`sessionLifecycleKey / firstTurnEndSeq / lastTurnEndSeq / detectorPolicyVersion` 四个字段，
**`createdAt` 不参与派生**。所以回溯时同时把 `createdAt` 更新到刷新时刻，
`observedAt <= createdAt` 自然成立，校验原样保留。

这比"加一条受控例外"干净得多：不削弱任何既有不变量，也不会给未来留下一条
"某些批次可以不满足 schema"的口子。原基线仍然通过 `retroactive` 字段留痕。

---

## 3. 设计方案

### 3.1 新增字段（最小侵入）

在 `BatchManifestBaselineV2Schema`（`schemas.ts:435-441`）增加两个可选字段：

```ts
const BatchManifestBaselineV2Schema = z.object({
  observedAt: isoDateTime,
  rootManifestDigest: sha256Hex,
  runtimeCatalogDigest: sha256Hex,
  complete: z.boolean(),
  ownershipCandidates: z.array(OwnershipCatalogCandidateV2Schema).max(1024).optional(),
  // 新增：回溯整理标记与原始基线留痕
  retroactive: z.object({
    reason: z.literal('SILENT_CONSOLIDATION'),
    originalObservedAt: isoDateTime,
    originalComplete: z.boolean(),
    refreshedAt: isoDateTime,
  }).strict().optional(),
}).strict()
```

`retroactive` 存在时：
- 放行 `observedAt > createdAt` 的校验；
- 保留 `originalObservedAt` / `originalComplete`，事后可查"这条基线原来是坏的"。

### 3.2 新增批次状态转移

`NEEDS_ATTENTION` → `FROZEN`（受控复归），仅当：
- 有 `retroactive` 标记，或
- 显式调用重试入口且该批次不在 `ROUTE_UNAVAILABLE`。

`recover()` 里已有 `DETECTION_CLAIMED → NEEDS_ATTENTION` 的复位逻辑，复归走同样的原子路径。

### 3.3 幂等与续点（用户最关心）

**每批独立提交，失败只影响该批。** 具体：

| 阶段 | 落盘时机 | 中断后行为 |
|---|---|---|
| 批次复归 FROZEN | 立即 | 已复归的批次保留，不重复复归 |
| 批次 claim | 立即 | `recover()` 会把 `DETECTION_CLAIMED` 复位成 `NEEDS_ATTENTION` |
| 批次提交结果 | 立即 | 已成功的批次状态是 `COMMITTED_*`，不会被再次选中 |
| 整体任务进度 | 每批完成后 | 读 `session_batches` 即可算出已完成/剩余 |

**因此天然支持续点**：重新点一次「一键静默整理」，只会处理仍处于 `NEEDS_ATTENTION` 的批次。

### 3.4 并发与限流

- 并发 2~3（用户确认），带指数退避。
- 复用 `detectorRetryableFailureCodes`（`batch-detector-worker.ts:62-65`：`MODEL_STREAM_FAILED` / `MODEL_TIMEOUT`）。
- 现有 `DETECTOR_MAX_ATTEMPTS = 2` 保持不变，外层再加一层退避。

### 3.5 进度条

按 `已完成批次数 / 总待救批次数` 计算真实百分比。数据源是 `session_batches`，不用额外状态表。

---

## 4. 实现清单

| # | 文件 | 改动 |
|---|---|---|
| 1 | `src/domain/v2/schemas.ts` | 基线加 `retroactive` 字段；放行校验 |
| 2 | `src/application/batch/session-batch-coordinator.ts` | 新增 `reopenForRetroactiveConsolidation(batchId)` |
| 3 | `src/application/detection/batch-detector-worker.ts` | 允许领取 `NEEDS_ATTENTION`（仅带 retroactive 标记的） |
| 4 | `src/application/consolidation/silent-consolidation.ts`（新建） | 编排：静默检测 → 刷基线 → 逐批重跑 → 进度 |
| 5 | `src/host/index.ts` | 暴露 RPC 入口 |
| 6 | `src/client/` | 一键按钮 + 进度条 |
| 7 | 版本三处 | 1.39.0 → 1.40.0 |

---

## 5. 风险与对策

| 风险 | 对策 |
|---|---|
| 复归批次后游标错乱 | 只复归 `NEEDS_ATTENTION`，不回退游标；`#advanceCursor` 的 `batch.lastTurnEndSeq <= detected` 早退守卫（`batch-detector-worker.ts:763`）已能兜住 |
| 静默检测误判（用户其实还在用） | 用 `sessionIdleMs = 30 分钟`（`schemas.ts:33`），并要求全部会话同时满足 |
| 基线刷到一半失败 | 每批刷新后立即落盘，失败批次保持 `NEEDS_ATTENTION`，下次续点 |
| 污染增量链路 | 回溯通道独立入口，只处理显式标记的批次 |
| 421 个 `ROUTE_UNAVAILABLE` 被误伤 | 重试入口默认排除 `failureCode === 'ROUTE_UNAVAILABLE'` |

---

## 6. 验证方式

1. `npx tsdown` 构建通过。
2. 新增单测：
   - 带 `retroactive` 的批次能复归并被领取；
   - 不带标记的 `NEEDS_ATTENTION` 不能被领取；
   - 回退游标不发生（断言 `detectedThroughTurnEndSeq` 不变）；
   - 中断后续点只处理剩余批次。
3. `node probes/candidate/verify.mjs` 七项 PASS。
4. 真实跑一次，核对：待救 19 批 → 完成数 + 剩余数 = 19。
