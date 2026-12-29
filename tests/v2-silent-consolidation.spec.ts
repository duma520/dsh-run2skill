import { describe, expect, it, vi } from 'vitest'
import { SessionBatchCoordinator } from '../src/application/batch/index.js'
import { BatchDetectorWorker, type BatchDetectorClient } from '../src/application/detection/index.js'
import {
  SilentConsolidationService,
  type SilentConsolidationProgress,
} from '../src/application/consolidation/silent-consolidation.js'
import {
  deriveTurnObservationContentDigestV2,
  deriveTurnObservationIdV2,
  type SessionBatchV2,
  type TurnObservationV2,
} from '../src/domain/v2/index.js'
import { sha256Utf8 } from '../src/domain/observe/hashing.js'
import { createMemoryRun2skillV2Domain } from './support/memory-run2skill-v2-domain.js'
import { createMinimalV2Fixtures } from './support/v2-fixtures.js'

const MINUTE = 60_000
const BASE = Date.parse('2026-08-22T00:00:00.000Z')
const LIFECYCLE_KEY = createMinimalV2Fixtures().turnObservation.sessionLifecycleKey

function observation(options: { seq: number; observedAt: number }): TurnObservationV2 {
  const base = createMinimalV2Fixtures().turnObservation
  const turnInstanceDigest = sha256Utf8(`turn-${options.seq}`)
  const facts = {
    ...base,
    observationId: deriveTurnObservationIdV2({
      sessionLifecycleKey: base.sessionLifecycleKey,
      turnEndSeq: options.seq,
      turnInstanceDigest,
    }),
    turn: options.seq,
    turnStartSeq: options.seq - 1,
    turnEndSeq: options.seq,
    turnInstanceDigest,
    observedAt: new Date(options.observedAt).toISOString(),
    assistantOutcomeSummary: `outcome-${options.seq}`,
  }
  return {
    ...facts,
    contentDigest: deriveTurnObservationContentDigestV2(facts),
  }
}

function routeSnapshot() {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    policyVersion: 'batch-detector-v1',
    maxInputBytes: 32 * 1024,
    maxOutputBytes: 8 * 1024,
  }
}

interface World {
  readonly domain: ReturnType<typeof createMemoryRun2skillV2Domain>
  readonly coordinator: SessionBatchCoordinator
  readonly clock: { value: number }
  readonly freshComplete: { value: boolean }
}

function world(options?: { readonly routeUnavailable?: boolean }): World {
  const domain = createMemoryRun2skillV2Domain()
  const clock = { value: BASE }
  const freshComplete = { value: false }
  const coordinator = new SessionBatchCoordinator(domain, {
    captureBaseline: async () => ({
      observedAt: new Date(clock.value).toISOString(),
      rootManifestDigest: '1'.repeat(64),
      runtimeCatalogDigest: '2'.repeat(64),
      complete: freshComplete.value,
    }),
    captureRouteSnapshot: async () => {
      if (options?.routeUnavailable === true) throw new Error('no route')
      return routeSnapshot()
    },
    now: () => clock.value,
  })
  return { domain, coordinator, clock, freshComplete }
}

/** Records one Turn, freezes it into a batch (with an incomplete pre-Turn baseline), then runs the worker once. */
async function freezeAndDetect(
  target: World,
  detect: BatchDetectorClient,
): Promise<SessionBatchV2> {
  await target.coordinator.recordObservation(observation({ seq: 8, observedAt: target.clock.value }))
  await target.coordinator.requestSynthesis(LIFECYCLE_KEY)
  const frozen = await target.coordinator.flushRequested()
  expect(frozen).toHaveLength(1)
  // A failed route snapshot already parks the batch in NEEDS_ATTENTION; there is nothing for the worker to claim.
  if (frozen[0]!.state !== 'FROZEN') return frozen[0]!
  const worker = new BatchDetectorWorker(target.domain, {
    client: detect,
    retrySleep: async () => {},
    now: () => target.clock.value,
  })
  expect(await worker.runOnce()).toBe('PROCESSED')
  return frozen[0]!
}

const timeoutClient = {
  detect: async (): Promise<never> => { throw Object.assign(new Error('timeout'), { code: 'MODEL_TIMEOUT' }) },
}

describe('v2 silent consolidation (retroactive reopen)', () => {
  it('reopens a failed explicit batch with a fresh baseline without moving the cursor backwards', async () => {
    const target = world()
    const batch = await freezeAndDetect(target, timeoutClient)
    expect(batch.batchManifestBaseline.complete).toBe(false)
    expect(target.domain.sessionBatches.get(batch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { failureCode: 'MODEL_TIMEOUT' },
    })
    const failedCursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(failedCursor.activeBatchId).toBeUndefined()
    expect(failedCursor.detectedThroughTurnEndSeq).toBe(8)

    // A plain NEEDS_ATTENTION batch stays unclaimable until it is explicitly reopened.
    const probe = { calls: 0, detect: async () => { probe.calls += 1; return { result: 'NONE' } } }
    const idle = new BatchDetectorWorker(target.domain, { client: probe, now: () => target.clock.value })
    expect(await idle.runOnce()).toBe('IDLE')
    expect(probe.calls).toBe(0)

    target.freshComplete.value = true
    target.clock.value = BASE + 10 * MINUTE
    const reopened = await target.coordinator.reopenForRetroactiveConsolidation(batch.batchId)
    expect(reopened.reopened).toBe(true)
    expect(reopened.batch).toMatchObject({
      batchId: batch.batchId,
      state: 'FROZEN',
      triggerReasons: ['EXPLICIT'],
      detector: { result: 'NOT_RUN', calls: [], intentIds: [], carry: [] },
      batchManifestBaseline: {
        complete: true,
        observedAt: new Date(target.clock.value).toISOString(),
        retroactive: {
          reason: 'SILENT_CONSOLIDATION',
          originalComplete: false,
          originalObservedAt: new Date(BASE).toISOString(),
        },
      },
      createdAt: new Date(target.clock.value).toISOString(),
    })
    expect(reopened.batch?.batchManifestBaseline.retroactive?.priorFailures?.at(-1)).toMatchObject({
      failureCode: 'MODEL_TIMEOUT',
    })
    const reopenedCursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(reopenedCursor.activeBatchId).toBe(batch.batchId)
    expect(reopenedCursor.detectedThroughTurnEndSeq).toBe(8)
    expect(reopenedCursor.manualSynthesisRequest).toBeUndefined()

    // Reopening the same FROZEN batch again is idempotent and does not refresh the baseline twice.
    const again = await target.coordinator.reopenForRetroactiveConsolidation(batch.batchId)
    expect(again.reopened).toBe(true)
    expect(again.batch?.batchManifestBaseline.observedAt).toBe(reopened.batch?.batchManifestBaseline.observedAt)

    // Now the worker can claim it, and committing NONE clears the active slot while leaving the cursor where it is.
    const success = { calls: 0, detect: async () => { success.calls += 1; return { result: 'NONE' } } }
    const worker = new BatchDetectorWorker(target.domain, {
      client: success,
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    expect(await worker.runOnce()).toBe('PROCESSED')
    expect(success.calls).toBe(1)
    expect(target.domain.sessionBatches.get(batch.batchId)).toMatchObject({
      state: 'COMMITTED_NONE',
      detector: { result: 'NONE', calls: [{ outcome: 'SUCCEEDED' }], carry: [] },
    })
    const committedCursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(committedCursor.activeBatchId).toBeUndefined()
    expect(committedCursor.detectedThroughTurnEndSeq).toBe(8)
    expect(committedCursor.openExperienceCarry).toEqual([])
    expect(target.domain.experienceIntents.size).toBe(0)
  })

  it('refuses to reopen batches whose route was unavailable', async () => {
    const target = world({ routeUnavailable: true })
    const frozen = await freezeAndDetect(target, timeoutClient)
    expect(frozen.routeSnapshot.failureCode).toBe('ROUTE_UNAVAILABLE')
    const result = await target.coordinator.reopenForRetroactiveConsolidation(frozen.batchId)
    expect(result.reopened).toBe(false)
    expect(result.reason).toBe('ROUTE_UNAVAILABLE')
    expect(target.domain.sessionBatches.get(frozen.batchId)?.state).toBe('NEEDS_ATTENTION')
  })

  it('reports reopened:false for missing and already-committed batches', async () => {
    const target = world()
    const batch = await freezeAndDetect(target, timeoutClient)
    await target.coordinator.reopenForRetroactiveConsolidation(batch.batchId)
    await new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    }).runOnce()
    const result = await target.coordinator.reopenForRetroactiveConsolidation(batch.batchId)
    expect(result).toMatchObject({ reopened: false, reason: 'NOT_ELIGIBLE' })
    await expect(target.coordinator.reopenForRetroactiveConsolidation('batch_does_not_exist')).resolves.toMatchObject({
      reopened: false,
      reason: 'MISSING',
    })
  })
})

describe('v2 silent consolidation service', () => {
  function service(target: World, wake: () => void, overrides?: {
    readonly sessionIdleMs?: number
    readonly maxWaitMs?: number
    readonly maxOuterAttempts?: number
    readonly pollMs?: number
  }) {
    return new SilentConsolidationService({
      domain: target.domain,
      coordinator: target.coordinator,
      wake,
      now: () => target.clock.value,
      sleep: async ms => { target.clock.value += ms },
      pollMs: overrides?.pollMs ?? 1,
      retryBackoffMs: 0,
      maxWaitMs: overrides?.maxWaitMs ?? 60_000,
      ...(overrides?.maxOuterAttempts === undefined ? {} : { maxOuterAttempts: overrides.maxOuterAttempts }),
      sessionIdleMs: overrides?.sessionIdleMs ?? 0,
    })
  }

  async function waitDone(service: SilentConsolidationService): Promise<SilentConsolidationProgress> {
    await vi.waitFor(() => { expect(service.progress().phase).toBe('DONE') }, { timeout: 5_000 })
    return service.progress()
  }

  it('drains an eligible batch through one click and reports 100% when done', async () => {
    const target = world()
    const batch = await freezeAndDetect(target, timeoutClient)
    const successWorker = new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    let wakeCalls = 0
    const run = service(target, () => {
      wakeCalls += 1
      void successWorker.runOnce()
    })

    expect(run.progress()).toMatchObject({ phase: 'IDLE', remaining: 1, total: 0, percent: 100 })
    const started = run.start()
    expect(started).toMatchObject({ phase: 'RUNNING', total: 1, completed: 0, percent: 0 })
    const done = await waitDone(run)
    expect(done).toMatchObject({
      phase: 'DONE',
      total: 1,
      completed: 1,
      succeeded: 1,
      failed: 0,
      remaining: 0,
      percent: 100,
    })
    expect(wakeCalls).toBe(1)
    expect(target.domain.sessionBatches.get(batch.batchId)).toMatchObject({ state: 'COMMITTED_NONE' })

    // Nothing left: a second click finishes immediately without waking anything.
    const empty = run.start()
    expect(empty).toMatchObject({ phase: 'DONE', total: 0, remaining: 0 })
    expect(wakeCalls).toBe(1)
    await run.dispose()
  })

  it('retries through its outer budget, has zero cursor rollback, and continues on the next click', async () => {
    const target = world()
    const batch = await freezeAndDetect(target, timeoutClient)
    const failingWorker = new BatchDetectorWorker(target.domain, {
      client: timeoutClient,
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    let worker: BatchDetectorWorker = failingWorker
    const run = service(target, () => { void worker.runOnce() }, { maxOuterAttempts: 2 })
    run.start()
    const first = await waitDone(run)
    expect(first).toMatchObject({ phase: 'DONE', total: 1, completed: 1, succeeded: 0, failed: 1, remaining: 1 })
    expect(target.domain.sessionBatches.get(batch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { failureCode: 'MODEL_TIMEOUT' },
    })
    const cursorAfterFailure = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursorAfterFailure.activeBatchId).toBeUndefined()
    expect(cursorAfterFailure.detectedThroughTurnEndSeq).toBe(8)

    // User comes back later and clicks again: the remaining batch is picked up and finishes.
    worker = new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    const second = run.start()
    expect(second).toMatchObject({ phase: 'RUNNING', total: 1 })
    const done = await waitDone(run)
    expect(done).toMatchObject({ phase: 'DONE', total: 1, completed: 1, succeeded: 1, failed: 0, remaining: 0, percent: 100 })
    expect(target.domain.sessionBatches.get(batch.batchId)).toMatchObject({ state: 'COMMITTED_NONE' })
    const cursorAfterCommit = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursorAfterCommit.activeBatchId).toBeUndefined()
    expect(cursorAfterCommit.detectedThroughTurnEndSeq).toBe(8)
    await run.dispose()
  })

  it('skips ROUTE_UNAVAILABLE history and never wakes the worker for it', async () => {
    const target = world({ routeUnavailable: true })
    const frozen = await freezeAndDetect(target, timeoutClient)
    const wake = vi.fn()
    const run = service(target, wake)
    expect(run.progress()).toMatchObject({ phase: 'IDLE', remaining: 0 })
    const started = run.start()
    expect(started).toMatchObject({ phase: 'DONE', total: 0, remaining: 0 })
    expect(wake).not.toHaveBeenCalled()
    expect(target.domain.sessionBatches.get(frozen.batchId)?.state).toBe('NEEDS_ATTENTION')
    await run.dispose()
  })

  it('waits for the quiet window before waking the worker', async () => {
    const target = world()
    await freezeAndDetect(target, timeoutClient)
    target.clock.value = BASE + 15 * MINUTE
    const global = target.domain.global.get()
    const cursor = global.sessions[LIFECYCLE_KEY]!
    await target.domain.global.set({
      ...global,
      sessions: {
        ...global.sessions,
        [LIFECYCLE_KEY]: { ...cursor, lastActivityAt: new Date(target.clock.value).toISOString() },
      },
    })
    const wake = vi.fn()
    const run = service(target, wake, { sessionIdleMs: 5 * MINUTE, pollMs: 1000, maxWaitMs: 30_000 })
    const started = run.start()
    expect(started.phase).toBe('WAITING_QUIET')
    expect(started.quietRemainingMs).toBeGreaterThan(0)
    expect(wake).not.toHaveBeenCalled()
    const done = await waitDone(run)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(done).toMatchObject({ phase: 'DONE', total: 1, failed: 1 })
    expect(done.lastError).toBeUndefined()
    await run.dispose()
  })

  it('marks the run stopped if disposed while working and reports remaining batches', async () => {
    const target = world()
    const batch = await freezeAndDetect(target, timeoutClient)
    const wake = vi.fn()
    const run = service(target, wake, { maxOuterAttempts: 3 })
    run.start()
    await run.dispose()
    const progress = run.progress()
    expect(progress.phase).toBe('DONE')
    expect(target.domain.sessionBatches.get(batch.batchId)?.state).not.toBe('COMMITTED_NONE')
    // start() after dispose is inert.
    expect(run.start()).toMatchObject({ phase: 'DONE' })
  })
})

describe('v2 retroactive reopen behind the durable cursor', () => {
  function restartedCoordinator(target: World): SessionBatchCoordinator {
    return new SessionBatchCoordinator(target.domain, {
      captureBaseline: async () => ({
        observedAt: new Date(target.clock.value).toISOString(),
        rootManifestDigest: '1'.repeat(64),
        runtimeCatalogDigest: '2'.repeat(64),
        complete: true,
      }),
      captureRouteSnapshot: async () => routeSnapshot(),
      now: () => target.clock.value,
    })
  }

  /** Failed explicit batch at turn 8, then Turns 9..13 frozen by threshold and committed, so detected = 13. */
  async function failAtTurn8ThenAdvanceToTurn13(target: World): Promise<SessionBatchV2> {
    const frozen = await freezeAndDetect(target, timeoutClient)
    const failed = target.domain.sessionBatches.get(frozen.batchId)!
    expect(failed.state).toBe('NEEDS_ATTENTION')
    target.clock.value = BASE + 9 * MINUTE
    for (let seq = 9; seq <= 13; seq += 1) {
      const result = await target.coordinator.recordObservation(observation({ seq, observedAt: target.clock.value }))
      expect(result.observationChanged).toBe(true)
      if (seq === 13) expect(result.batchChanged).toBe(true)
    }
    const worker = new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    expect(await worker.runOnce()).toBe('PROCESSED')
    const cursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursor.activeBatchId).toBeUndefined()
    expect(cursor.detectedThroughTurnEndSeq).toBe(13)
    return failed
  }

  it('recovers a Session whose reopened batch ends behind detectedThroughTurnEndSeq', async () => {
    const target = world()
    target.freshComplete.value = true
    const failed = await failAtTurn8ThenAdvanceToTurn13(target)
    target.clock.value = BASE + 20 * MINUTE
    const reopened = await target.coordinator.reopenForRetroactiveConsolidation(failed.batchId)
    expect(reopened.reopened).toBe(true)
    expect(target.domain.global.get().sessions[LIFECYCLE_KEY]).toMatchObject({
      activeBatchId: failed.batchId,
      detectedThroughTurnEndSeq: 13,
    })

    // A fresh process (fresh coordinator instance) runs recover on restart.
    const restarted = restartedCoordinator(target)
    await expect(restarted.recover()).resolves.toBeUndefined()
    const cursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursor.activeBatchId).toBe(failed.batchId)
    expect(cursor.detectedThroughTurnEndSeq).toBe(13)
    // Any baseline rebound by recovery must stay inside the durable cursor range.
    if (cursor.batchManifestBaseline !== undefined) {
      expect(cursor.batchManifestBaseline.afterTurnEndSeq).toBeGreaterThanOrEqual(13)
      expect(cursor.batchManifestBaseline.afterTurnEndSeq).toBeLessThanOrEqual(cursor.observedThroughTurnEndSeq)
    }

    // The worker can still claim and commit the reopened batch, releasing the slot without rolling back.
    const worker = new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    expect(await worker.runOnce()).toBe('PROCESSED')
    const committed = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(committed.activeBatchId).toBeUndefined()
    expect(committed.detectedThroughTurnEndSeq).toBe(13)
    expect(target.domain.sessionBatches.get(failed.batchId)?.state).toBe('COMMITTED_NONE')
  })

  it('keeps recording new Turns while a retroactively reopened batch holds the active slot', async () => {
    const target = world()
    target.freshComplete.value = true
    const failed = await failAtTurn8ThenAdvanceToTurn13(target)
    target.clock.value = BASE + 20 * MINUTE
    await target.coordinator.reopenForRetroactiveConsolidation(failed.batchId)

    target.clock.value = BASE + 21 * MINUTE
    const recorded = await target.coordinator.recordObservation(observation({ seq: 14, observedAt: target.clock.value }))
    expect(recorded.observationChanged).toBe(true)
    expect(recorded.batchChanged).toBe(false)
    const cursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursor.activeBatchId).toBe(failed.batchId)
    expect(cursor.observedThroughTurnEndSeq).toBe(14)
    expect(cursor.detectedThroughTurnEndSeq).toBe(13)
    if (cursor.batchManifestBaseline !== undefined) {
      expect(cursor.batchManifestBaseline.afterTurnEndSeq).toBe(13)
    }
  })

  it('advances many terminal batch cursors in one global commit on recover', async () => {
    const target = world()
    target.freshComplete.value = true
    for (const seq of [8, 9, 10]) {
      target.clock.value = BASE + seq * MINUTE
      await target.coordinator.recordObservation(observation({ seq, observedAt: target.clock.value }))
      await target.coordinator.requestSynthesis(LIFECYCLE_KEY)
      expect(await target.coordinator.flushRequested()).toHaveLength(1)
      const worker = new BatchDetectorWorker(target.domain, {
        client: timeoutClient,
        retrySleep: async () => {},
        now: () => target.clock.value,
      })
      expect(await worker.runOnce()).toBe('PROCESSED')
    }
    // Simulate a crash that wrote the terminal batches but not their cursor advances.
    const global = target.domain.global.get()
    const { activeBatchId: _active, batchManifestBaseline: _baseline, manualSynthesisRequest: _manual, ...rest } =
      global.sessions[LIFECYCLE_KEY]!
    await target.domain.global.set({
      ...global,
      sessions: {
        ...global.sessions,
        [LIFECYCLE_KEY]: { ...rest, detectedThroughTurnEndSeq: 8, updatedAt: new Date(target.clock.value).toISOString() },
      },
    })
    const writesBefore = target.domain.writeLog.filter(name => name === 'global').length
    const worker = new BatchDetectorWorker(target.domain, {
      client: { detect: async () => ({ result: 'NONE' }) },
      retrySleep: async () => {},
      now: () => target.clock.value,
    })
    await worker.recover()
    const writesAfter = target.domain.writeLog.filter(name => name === 'global').length
    expect(writesAfter - writesBefore).toBe(1)
    const cursor = target.domain.global.get().sessions[LIFECYCLE_KEY]!
    expect(cursor.detectedThroughTurnEndSeq).toBe(10)
    expect(cursor.activeBatchId).toBeUndefined()
  })

  it('re-resolves the route on reopen so a retry leaves a provider that no longer exists', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const clock = { value: BASE }
    let route = {
      provider: 'doubao',
      model: 'seed-2',
      policyVersion: 'batch-detector-v1',
      maxInputBytes: 32 * 1024,
      maxOutputBytes: 8 * 1024,
    }
    let captures = 0
    const coordinator = new SessionBatchCoordinator(domain, {
      captureBaseline: async () => ({
        observedAt: new Date(clock.value).toISOString(),
        rootManifestDigest: '1'.repeat(64),
        runtimeCatalogDigest: '2'.repeat(64),
        complete: false,
      }),
      captureRouteSnapshot: async () => {
        captures += 1
        return route
      },
      now: () => clock.value,
    })
    const target = { domain, coordinator, clock, freshComplete: { value: false } }

    const batch = await freezeAndDetect(target, timeoutClient)
    expect(batch.routeSnapshot).toMatchObject({ provider: 'doubao', model: 'seed-2' })
    expect(captures).toBe(1)

    route = { ...route, provider: 'workbuddy', model: 'deepseek-v4.1-flash' }
    clock.value = BASE + 10 * MINUTE
    const reopened = await coordinator.reopenForRetroactiveConsolidation(batch.batchId)
    expect(reopened.reopened).toBe(true)
    expect(reopened.batch?.routeSnapshot).toMatchObject({ provider: 'workbuddy', model: 'deepseek-v4.1-flash' })
    expect(captures).toBe(2)
  })
})
