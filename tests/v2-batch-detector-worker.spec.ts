import { describe, expect, it } from 'vitest'
import { BatchDetectorWorker, type BatchDetectorClient, type DetectorCommitFailure, type InvalidDetectorOutputDiagnosis } from '../src/application/detection/index.js'
import { createMemoryRun2skillV2Domain } from './support/memory-run2skill-v2-domain.js'
import { createMinimalV2Fixtures } from './support/v2-fixtures.js'
import { canonicalJson } from '../src/domain/learn/identity.js'
import { sha256Utf8 } from '../src/domain/observe/hashing.js'
import { isExplicitSaveRequestV1 } from '../src/domain/observe/trigger.js'
import {
  RUN2SKILL_V2_LIMITS,
  SessionBatchV2Schema,
  TurnObservationV2Schema,
  deriveSessionBatchIdV2,
  deriveTurnObservationContentDigestV2,
  deriveTurnObservationIdV2,
  selectBoundedEvidenceRefsV2,
} from '../src/domain/v2/index.js'

type TableName = 'turn_observations' | 'session_batches' | 'experience_intents' | 'proposal_lineages' | 'legacy_items'

async function seedFrozenBatch() {
  const domain = createMemoryRun2skillV2Domain()
  const fixtures = createMinimalV2Fixtures()
  await domain.table('turn_observations').put(fixtures.turnObservation.observationId, fixtures.turnObservation)
  const batch = SessionBatchV2Schema.parse(fixtures.sessionBatch)
  await domain.table('session_batches').put(batch.batchId, batch)
  await domain.global.set({
    ...domain.global.get(),
    sessions: {
      [fixtures.sessionBatch.sessionLifecycleKey]: {
        observedThroughTurnEndSeq: fixtures.sessionBatch.lastTurnEndSeq,
        detectedThroughTurnEndSeq: 0,
        activeBatchId: fixtures.sessionBatch.batchId,
        lastActivityAt: fixtures.turnObservation.observedAt,
        openExperienceCarry: [],
        updatedAt: fixtures.sessionBatch.updatedAt,
      },
    },
  })
  return { domain, fixtures: { ...fixtures, sessionBatch: batch } }
}

function client(result: Awaited<ReturnType<BatchDetectorClient['detect']>>) {
  let calls = 0
  return {
    get calls() { return calls },
    detect: async () => {
      calls += 1
      return result
    },
  }
}

describe('v2 Batch Detector worker', () => {
  it('does not mistake an empty evidence digest shared by attachment turns for new feedback', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const original = fixtures.turnObservation
    const previousFacts = { ...original, turnEndSeq: 3, turn: 1 }
    const previous = TurnObservationV2Schema.parse({ ...previousFacts,
      observationId: deriveTurnObservationIdV2(previousFacts), contentDigest: deriveTurnObservationContentDigestV2(previousFacts),
    })
    const emptyFacts = { ...original, directUserEvidence: [], evidenceDigest: sha256Utf8(canonicalJson([])), completeness: 'INCOMPLETE' as const }
    const current = TurnObservationV2Schema.parse({ ...emptyFacts, contentDigest: deriveTurnObservationContentDigestV2(emptyFacts) })
    const otherFacts = { ...emptyFacts, turnEndSeq: 5, turn: 1 }
    const other = TurnObservationV2Schema.parse({ ...otherFacts,
      observationId: deriveTurnObservationIdV2(otherFacts), contentDigest: deriveTurnObservationContentDigestV2(otherFacts),
    })
    for (const item of [previous, other, current]) await domain.table('turn_observations').put(item.observationId, item)
    const manifest = [{ observationId: current.observationId, turnStartSeq: current.turnStartSeq, turnEndSeq: current.turnEndSeq, evidenceDigest: current.evidenceDigest, completeness: current.completeness }]
    await domain.table('session_batches').put(fixtures.sessionBatch.batchId, SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch, observationManifest: manifest, observationManifestDigest: sha256Utf8(canonicalJson(manifest)),
    }))
    const global = domain.global.get()
    await domain.global.set({ ...global, sessions: { ...global.sessions,
      [current.sessionLifecycleKey]: { ...global.sessions[current.sessionLifecycleKey]!, openExperienceCarry: [{
        summary: '等待结果', behaviorSignatureDraft: 'a'.repeat(64), evidenceDigests: [previous.evidenceDigest, other.evidenceDigest], remainingBatches: 1,
      }] },
    } })
    await new BatchDetectorWorker(domain, { client: { detect: async input => {
      expect(input.observations.some(item => item.observationId === other.observationId)).toBe(false)
      return { result: 'READY', intents: [{ persistenceScope: 'PROJECT', experienceType: 'WORKFLOW', applicabilitySummary: '项目流程',
        keySteps: ['运行检查'], prohibitions: [], evidenceDigests: [previous.evidenceDigest, current.evidenceDigest], completeness: { status: 'COMPLETE', blockers: [] },
      }] }
    } } }).runOnce()
    expect(domain.experienceIntents.size).toBe(0)
    // Behaviour change (v1.23.0). This used to assert NEEDS_ATTENTION, which is
    // the case contradicting its own sibling right below: both windows carry no
    // User text of their own, and only this one has a carry-restored Turn. That
    // single restored Turn flipped the citability test and parked the batch for
    // the User to inspect something they cannot act on. What the test still
    // pins down — `other`'s shared empty digest never reaches the model — is
    // asserted inside `detect` above and unchanged.
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)!.state).toBe('COMMITTED_NONE')
  })

  it('re-reads pending evidence from earlier turns and binds it together with current feedback', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const excerpt = '以后提交前先运行测试；正在等待验证结果。'
    const directUserEvidence = [{
      source: 'USER_DIRECT' as const, messageSeq: 1, excerpt, excerptDigest: sha256Utf8(excerpt),
      redactionKinds: [], truncated: false,
    }]
    const facts = { ...fixtures.turnObservation, turn: 1, turnEndSeq: 3, directUserEvidence,
      evidenceDigest: sha256Utf8(canonicalJson(directUserEvidence)),
    }
    const previous = TurnObservationV2Schema.parse({
      ...facts, observationId: deriveTurnObservationIdV2(facts), contentDigest: deriveTurnObservationContentDigestV2(facts),
    })
    await domain.table('turn_observations').put(previous.observationId, previous)
    const global = domain.global.get()
    await domain.global.set({ ...global, sessions: { ...global.sessions,
      [fixtures.sessionBatch.sessionLifecycleKey]: { ...global.sessions[fixtures.sessionBatch.sessionLifecycleKey]!,
        openExperienceCarry: [{ summary: '等待测试验证', behaviorSignatureDraft: 'a'.repeat(64), evidenceDigests: [previous.evidenceDigest], remainingBatches: 1 }],
      },
    } })
    const worker = new BatchDetectorWorker(domain, { client: {
      detect: async input => {
        expect(input.observations.some(item => item.observationId === previous.observationId && item.directUserEvidence[0]?.excerpt === excerpt)).toBe(true)
        return { result: 'READY', intents: [{
          persistenceScope: 'PROJECT', experienceType: 'WORKFLOW', applicabilitySummary: '提交代码前',
          keySteps: ['运行测试'], prohibitions: [], evidenceDigests: [previous.evidenceDigest, fixtures.turnObservation.evidenceDigest],
          completeness: { status: 'COMPLETE', blockers: [] },
        }] }
      },
    } })
    await worker.runOnce()
    const intent = [...domain.experienceIntents.values()][0]!
    expect(intent.evidenceRefs.map(item => item.observationId)).toEqual(expect.arrayContaining([previous.observationId, fixtures.turnObservation.observationId]))
    expect(domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]!.openExperienceCarry).toEqual([])
  })

  it('leaves ordinary frozen batches untouched while automatic learning is off', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    domain.sessionBatches.set(fixtures.sessionBatch.batchId, SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch,
      triggerReasons: ['THRESHOLD'],
    }))
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, {
      client: model,
      permitBatch: batch => batch.triggerReasons.includes('EXPLICIT'),
    })

    expect(await worker.runOnce()).toBe('IDLE')
    expect(model.calls).toBe(0)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)?.state).toBe('FROZEN')
  })

  it('parks a frozen batch as ROUTE_UNAVAILABLE when its provider has no registered adapter', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    let detectCalls = 0
    const worker = new BatchDetectorWorker(domain, {
      client: {
        isRouteAvailable: () => false,
        detect: async () => { detectCalls += 1; return { result: 'NONE' } },
      },
    })

    expect(await worker.runOnce()).toBe('PROCESSED')
    expect(detectCalls).toBe(0)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      routeSnapshot: { provider: 'unavailable', model: 'unavailable', failureCode: 'ROUTE_UNAVAILABLE' },
      detector: { result: 'NEEDS_ATTENTION', failureCode: 'ROUTE_UNAVAILABLE', calls: [], intentIds: [] },
    })
    const cursor = domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]!
    expect(cursor.activeBatchId).toBeUndefined()
    expect(cursor.detectedThroughTurnEndSeq).toBe(fixtures.sessionBatch.lastTurnEndSeq)
  })

  it('does not claim a frozen batch while clear-all owns the purge fence', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    await domain.global.set({
      ...domain.global.get(),
      purgeJournal: {
        schemaVersion: 1,
        purgeId: `purge_${'a'.repeat(64)}`,
        scopeBinding: { scope: 'ALL' },
        hideBefore: '2026-08-23T12:00:00.000Z',
        phase: 'QUIESCED',
        updatedAt: '2026-08-23T12:00:00.000Z',
      },
    })
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, { client: model })

    expect(await worker.runOnce()).toBe('IDLE')
    expect(model.calls).toBe(0)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)?.state).toBe('FROZEN')
  })

  it('still detects an explicit save batch while automatic learning is off', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    domain.sessionBatches.set(fixtures.sessionBatch.batchId, SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch,
      triggerReasons: ['EXPLICIT'],
    }))
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, {
      client: model,
      permitBatch: batch => batch.triggerReasons.includes('EXPLICIT'),
    })

    expect(await worker.runOnce()).toBe('PROCESSED')
    expect(model.calls).toBe(1)
  })

  it('reserves one call and commits NONE without downstream work', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, { client: model, now: () => 1 })
    expect(await worker.runOnce()).toBe('PROCESSED')
    expect(await worker.runOnce()).toBe('IDLE')
    expect(model.calls).toBe(1)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_NONE',
      detector: { result: 'NONE', calls: [{ outcome: 'SUCCEEDED' }], intentIds: [], carry: [] },
    })
    expect(domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]).toMatchObject({
      detectedThroughTurnEndSeq: fixtures.sessionBatch.lastTurnEndSeq,
      openExperienceCarry: [],
    })
  })

  it('commits bounded DEFER carry into both batch and session cursor', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const carry = {
      summary: '用户正在形成一个可复用流程，但当前结果尚未完成。',
      behaviorSignatureDraft: 'a'.repeat(64),
      evidenceDigests: [fixtures.turnObservation.evidenceDigest],
    }
    const worker = new BatchDetectorWorker(domain, { client: client({ result: 'DEFER', carry: [carry] }) })
    await worker.runOnce()
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_DEFER',
      detector: { result: 'DEFER', carry: [{ ...carry, remainingBatches: 2 }] },
    })
    expect(domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]?.openExperienceCarry)
      .toEqual([{ ...carry, remainingBatches: 2 }])
    expect(domain.experienceIntents.size).toBe(0)
  })

  it('materializes READY intents once and commits their deterministic identities', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const model = client({
      result: 'READY',
      intents: [{
        persistenceScope: 'PROJECT',
        experienceType: 'WORKFLOW',
        applicabilitySummary: '制作网页小游戏时使用这套流程。',
        keySteps: ['先分析需求', '再设计架构', '编写代码', '最后测试'],
        prohibitions: ['不得跳过测试'],
        evidenceDigests: [fixtures.turnObservation.evidenceDigest],
        completeness: { status: 'COMPLETE', blockers: [] },
      }],
    })
    const first = new BatchDetectorWorker(domain, { client: model })
    const second = new BatchDetectorWorker(domain, { client: model })
    await Promise.all([first.runOnce(), second.runOnce()])
    expect(model.calls).toBe(1)
    expect(domain.experienceIntents.size).toBe(1)
    const intent = [...domain.experienceIntents.values()][0]!
    expect(intent).toMatchObject({
      batchId: fixtures.sessionBatch.batchId,
      status: 'WAITING_FOR_QUIESCENCE',
      revision: 2,
      quiescence: { state: 'WAITING', batchLastTurnEndSeq: fixtures.sessionBatch.lastTurnEndSeq },
    })
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_READY',
      detector: { result: 'READY', intentIds: [intent.intentId] },
    })
  })

  it('normalizes safe detector envelope drift and direct-evidence digests without another model call', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const excerptDigest = fixtures.turnObservation.directUserEvidence[0]!.excerptDigest
    const model = client({
      result: 'READY',
      diagnosticNote: 'ignored adapter-only drift',
      intents: [{
        persistenceScope: 'PROJECT',
        experienceType: 'WORKFLOW',
        applicabilitySummary: '制作网页小游戏时使用这套流程。',
        keySteps: ['先分析需求', '再设计架构', '编写代码', '最后测试'],
        prohibitions: ['不得跳过测试'],
        evidenceDigests: [excerptDigest],
        completeness: { status: 'COMPLETE', blockers: [], diagnosticNote: 'ignored' },
        diagnosticNote: 'ignored',
      }],
    })
    const worker = new BatchDetectorWorker(domain, { client: model })

    await worker.runOnce()

    expect(model.calls).toBe(1)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_READY',
      detector: { result: 'READY' },
    })
    expect([...domain.experienceIntents.values()][0]).toMatchObject({
      evidenceDigests: [fixtures.turnObservation.evidenceDigest],
    })
  })

  it('still rejects detector evidence that belongs to neither an observation nor its direct evidence', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const model = client({
      result: 'READY',
      intents: [{
        persistenceScope: 'PROJECT',
        experienceType: 'WORKFLOW',
        applicabilitySummary: '制作网页小游戏时使用这套流程。',
        keySteps: ['先分析需求', '再设计架构', '编写代码', '最后测试'],
        prohibitions: [],
        evidenceDigests: ['f'.repeat(64)],
        completeness: { status: 'COMPLETE', blockers: [] },
      }],
    })
    const worker = new BatchDetectorWorker(domain, { client: model })

    await worker.runOnce()

    expect(model.calls).toBe(1)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'INVALID_DETECTOR_OUTPUT' },
    })
  })

  it('names the failing branch and shows the model text when the answer is rejected', async () => {
    // The stored batch only keeps an output digest, so every historical
    // INVALID_DETECTOR_OUTPUT looked identical whether the model returned the
    // wrong shape or cited evidence it may not cite. Both branches must be
    // distinguishable from the diagnostic alone.
    const { domain, fixtures } = await seedFrozenBatch()
    const diagnoses: InvalidDetectorOutputDiagnosis[] = []
    const shaped = client({ result: 'READY', intents: [{ persistenceScope: 'PROJECT', applicabilitySummary: '', keySteps: [] }] })
    await new BatchDetectorWorker(domain, {
      client: shaped,
      onInvalidOutput: diagnosis => diagnoses.push(diagnosis),
    }).runOnce()

    expect(diagnoses).toHaveLength(1)
    expect(diagnoses[0]).toMatchObject({ branch: 'SHAPE', batchId: fixtures.sessionBatch.batchId })
    expect(diagnoses[0]?.detail).toMatch(/intents|applicabilitySummary|keySteps/u)
    // The excerpt has to be usable in a log line: bounded and free of newlines.
    expect(diagnoses[0]?.excerpt.length).toBeLessThanOrEqual(400)
    expect(diagnoses[0]?.excerpt).not.toMatch(/\n/u)

    const unbound: InvalidDetectorOutputDiagnosis[] = []
    const second = await seedFrozenBatch()
    const citing = client({
      result: 'READY',
      intents: [{
        persistenceScope: 'PROJECT',
        experienceType: 'WORKFLOW',
        applicabilitySummary: '制作网页小游戏时使用这套流程。',
        keySteps: ['先分析需求'],
        prohibitions: [],
        evidenceDigests: ['f'.repeat(64)],
        completeness: { status: 'COMPLETE', blockers: [] },
      }],
    })
    await new BatchDetectorWorker(second.domain, {
      client: citing,
      onInvalidOutput: diagnosis => unbound.push(diagnosis),
    }).runOnce()

    expect(unbound).toHaveLength(1)
    expect(unbound[0]).toMatchObject({ branch: 'EVIDENCE' })
    // Naming the offending digest is the whole point: "something was refused"
    // would leave the next reader exactly where the stored batch did.
    expect(unbound[0]?.detail).toContain('ffffffffffff')
  })

  it('still rejects the batch when the diagnostic observer throws', async () => {
    // Observation must never change the outcome: a broken observer would
    // otherwise turn a rejected batch into a thrown one and stall the pipeline.
    const { domain, fixtures } = await seedFrozenBatch()
    const worker = new BatchDetectorWorker(domain, {
      client: client({ result: 'READY', intents: [] }),
      onInvalidOutput: () => { throw new Error('observer exploded') },
    })

    await expect(worker.runOnce()).resolves.toBe('PROCESSED')
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'INVALID_DETECTOR_OUTPUT' },
    })
  })

  it('spends an exhausted carry item instead of failing the batch', async () => {
    // The model is told an item with 0 batches left must become an Intent or be
    // dropped. Before this, handing it back threw, and the throw parked the batch
    // in NEEDS_ATTENTION - a terminal state - while the expired item stayed on the
    // cursor. The next batch failed identically, so the Session could never
    // produce anything again. "Not learned" is a real outcome; "stuck forever" is
    // a defect.
    const { domain, fixtures } = await seedFrozenBatch()
    const lifecycleKey = fixtures.sessionBatch.sessionLifecycleKey
    const digest = fixtures.turnObservation.evidenceDigest
    const signature = 'a'.repeat(64)
    await domain.global.set({
      ...domain.global.get(),
      sessions: {
        ...domain.global.get().sessions,
        [lifecycleKey]: {
          ...domain.global.get().sessions[lifecycleKey]!,
          openExperienceCarry: [{
            summary: 'an item that has waited its two extra batches',
            behaviorSignatureDraft: signature,
            evidenceDigests: [digest],
            remainingBatches: 0,
          }],
        },
      },
    })
    const worker = new BatchDetectorWorker(domain, {
      client: client({ result: 'DEFER', carry: [{ summary: 'same item', behaviorSignatureDraft: signature, evidenceDigests: [digest] }] }),
    })

    await expect(worker.runOnce()).resolves.toBe('PROCESSED')

    const stored = domain.sessionBatches.get(fixtures.sessionBatch.batchId)
    // Nothing left to carry, so this is honestly a NONE batch - not a failure.
    expect(stored).toMatchObject({ state: 'COMMITTED_NONE', detector: { result: 'NONE', carry: [] } })
  })

  it('counts down a carry item that still has batches left', async () => {
    // The drop-only-when-exhausted rule must not shorten a live item's life.
    const { domain, fixtures } = await seedFrozenBatch()
    const lifecycleKey = fixtures.sessionBatch.sessionLifecycleKey
    const digest = fixtures.turnObservation.evidenceDigest
    const signature = 'b'.repeat(64)
    await domain.global.set({
      ...domain.global.get(),
      sessions: {
        ...domain.global.get().sessions,
        [lifecycleKey]: {
          ...domain.global.get().sessions[lifecycleKey]!,
          openExperienceCarry: [{
            summary: 'still maturing',
            behaviorSignatureDraft: signature,
            evidenceDigests: [digest],
            remainingBatches: 2,
          }],
        },
      },
    })
    await new BatchDetectorWorker(domain, {
      client: client({ result: 'DEFER', carry: [{ summary: 'still maturing', behaviorSignatureDraft: signature, evidenceDigests: [digest] }] }),
    }).runOnce()

    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_DEFER',
      detector: { result: 'DEFER', carry: [{ remainingBatches: 1 }] },
    })
  })

  it('asks the provider again when it drops the stream', async () => {
    // MODEL_STREAM_FAILED says nothing about the Turn being read, and
    // NEEDS_ATTENTION is terminal, so before this retry one dropped connection
    // destroyed a batch whose complete pre-Turn baseline can never be rebuilt.
    const { domain, fixtures } = await seedFrozenBatch()
    let calls = 0
    const flaky = {
      get calls() { return calls },
      detect: async () => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('stream died'), { code: 'MODEL_STREAM_FAILED' })
        return { result: 'NONE' as const }
      },
    }
    const sleeps: number[] = []
    const worker = new BatchDetectorWorker(domain, {
      client: flaky,
      retrySleep: async (attempt) => { sleeps.push(attempt) },
    })

    await worker.runOnce()

    expect(calls).toBe(2)
    expect(sleeps).toEqual([1])
    // The retry has to land the real answer, not just re-run the failure.
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'COMMITTED_NONE', detector: { result: 'NONE' },
    })
  })

  it('does not retry a failure the same input would reproduce', async () => {
    // An over-long answer is a property of the Turn, not of the connection:
    // asking again costs a full model call and returns the same thing.
    const { domain, fixtures } = await seedFrozenBatch()
    let calls = 0
    const tooLong = {
      get calls() { return calls },
      detect: async () => {
        calls += 1
        throw Object.assign(new Error('truncated'), { code: 'MODEL_OUTPUT_TRUNCATED' })
      },
    }
    const sleeps: number[] = []
    await new BatchDetectorWorker(domain, {
      client: tooLong,
      retrySleep: async (attempt) => { sleeps.push(attempt) },
    }).runOnce()

    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'MODEL_OUTPUT_TRUNCATED' },
    })
  })

  it('gives up after one retry instead of hammering the provider', async () => {
    // A provider that is genuinely down must not turn this batch into an
    // infinite loop: the detector slot is serial, so a retry storm would stall
    // every other Session's batch behind it.
    const { domain, fixtures } = await seedFrozenBatch()
    let calls = 0
    const down = {
      get calls() { return calls },
      detect: async () => {
        calls += 1
        throw Object.assign(new Error('timeout'), { code: 'MODEL_TIMEOUT' })
      },
    }
    const sleeps: number[] = []
    await new BatchDetectorWorker(domain, {
      client: down,
      retrySleep: async (attempt) => { sleeps.push(attempt) },
    }).runOnce()

    expect(calls).toBe(2)
    expect(sleeps).toEqual([1])
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'MODEL_TIMEOUT' },
    })
  })

  it('names why a detector result could not be written back', async () => {
    // DETECTOR_COMMIT_FAILED is the catch-all around writing a detector answer
    // back. Two live occurrences stored only that code, so "the batch moved
    // under us" and "the store rejected the write" were indistinguishable and
    // neither could be acted on. The cause has to reach the observer.
    const { domain, fixtures } = await seedFrozenBatch()
    const failures: DetectorCommitFailure[] = []
    // table() is overloaded per table name; this probe needs the union form.
    const table = domain.table as (name: TableName) => ReturnType<typeof domain.table>
    const refusing = {
      ...domain,
      table: (name: TableName) => {
        const real = table(name)
        if (name !== 'experience_intents') return real
        return { ...real, put: async (): Promise<void> => { throw new Error('storage refused the intent write') } }
      },
    }
    const worker = new BatchDetectorWorker(refusing as unknown as typeof domain, {
      client: client({
        result: 'READY',
        intents: [{
          persistenceScope: 'PROJECT',
          experienceType: 'WORKFLOW',
          applicabilitySummary: '制作网页小游戏时使用这套流程。',
          keySteps: ['先分析需求'],
          prohibitions: [],
          evidenceDigests: [fixtures.turnObservation.evidenceDigest],
          completeness: { status: 'COMPLETE', blockers: [] },
        }],
      }),
      onCommitFailed: diagnosis => failures.push(diagnosis),
    })

    await expect(worker.runOnce()).resolves.toBe('PROCESSED')

    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ attempt: 'OUTPUT' })
    // The message is the only thing that separates a lost race from a broken
    // store, so it must survive verbatim.
    expect(failures[0]?.detail).toContain('storage refused the intent write')
  })

  it('keeps the batch outcome when the commit-failure observer throws', async () => {
    // Same rule as the invalid-output observer: observation must never change
    // which branch is taken, because the batch is already claimed.
    const { domain, fixtures } = await seedFrozenBatch()
    // table() is overloaded per table name; this probe needs the union form.
    const table = domain.table as (name: TableName) => ReturnType<typeof domain.table>
    const refusing = {
      ...domain,
      table: (name: TableName) => {
        const real = table(name)
        if (name !== 'experience_intents') return real
        return { ...real, put: async (): Promise<void> => { throw new Error('nope') } }
      },
    }
    const worker = new BatchDetectorWorker(refusing as unknown as typeof domain, {
      client: client({
        result: 'READY',
        intents: [{
          persistenceScope: 'PROJECT',
          experienceType: 'WORKFLOW',
          applicabilitySummary: 'x',
          keySteps: ['y'],
          prohibitions: [],
          evidenceDigests: [fixtures.turnObservation.evidenceDigest],
          completeness: { status: 'COMPLETE', blockers: [] },
        }],
      }),
      onCommitFailed: () => { throw new Error('observer exploded') },
    })

    await expect(worker.runOnce()).resolves.toBe('PROCESSED')
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'DETECTOR_COMMIT_FAILED' },
    })
  })

  it('does not treat carry-restored Turns as this window when deciding citability', async () => {
    // The real shape behind 35 INVALID_DETECTOR_OUTPUT batches. A window of
    // tool-only Turns (COMPLETE outcome, no User text of its own) sits after a
    // Turn that did carry User words. That older Turn is restored from carry so
    // the model can finish the thread it started, which made
    // `observations.some(directUserEvidence.length > 0)` true for a window that
    // has no citable Turn of its own. The model answered READY, cited only the
    // restored digest - the only evidence it was shown - and was rejected as if
    // it had misbehaved. It is "nothing to learn in this window", so the batch
    // must commit NONE instead of parking in NEEDS_ATTENTION forever.
    const { domain, fixtures } = await seedFrozenBatch()
    const original = fixtures.turnObservation
    const emptyEvidence: readonly never[] = []
    const emptyDigest = sha256Utf8(canonicalJson(emptyEvidence))

    // The older Turn: real User words, lower seq, restored via carry.
    const earlier = (() => {
      const facts = { ...original, turnEndSeq: 3, turn: 1 }
      return TurnObservationV2Schema.parse({
        ...facts,
        observationId: deriveTurnObservationIdV2(facts),
        contentDigest: deriveTurnObservationContentDigestV2(facts),
      })
    })()
    // Two Turns in this window: COMPLETE but with no User text at all.
    const windowFacts = (turnEndSeq: number, turn: number) => ({
      ...original,
      turnEndSeq,
      turn,
      directUserEvidence: emptyEvidence,
      evidenceDigest: emptyDigest,
      completeness: 'COMPLETE' as const,
    })
    const first = windowFacts(8, 2)
    const second = windowFacts(9, 3)
    const windowObservations = [first, second].map(facts => TurnObservationV2Schema.parse({
      ...facts,
      observationId: deriveTurnObservationIdV2(facts),
      contentDigest: deriveTurnObservationContentDigestV2(facts),
    }))
    for (const item of [earlier, ...windowObservations]) {
      await domain.table('turn_observations').put(item.observationId, item)
    }
    const manifest = windowObservations.map(item => ({
      observationId: item.observationId,
      turnStartSeq: item.turnStartSeq,
      turnEndSeq: item.turnEndSeq,
      evidenceDigest: item.evidenceDigest,
      completeness: item.completeness,
    }))
    const widenedFacts = {
      sessionLifecycleKey: fixtures.sessionBatch.sessionLifecycleKey,
      firstTurnEndSeq: 8,
      lastTurnEndSeq: 9,
      detectorPolicyVersion: fixtures.sessionBatch.detectorPolicyVersion,
    }
    // A wider window is a different batch: the id derives from first/last
    // Turn, so the seeded single-Turn batch has to go and the cursor has to
    // follow the new active batch.
    await domain.table('session_batches').delete(fixtures.sessionBatch.batchId)
    const widenedBatchId = deriveSessionBatchIdV2(widenedFacts)
    await domain.table('session_batches').put(widenedBatchId, SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch,
      ...widenedFacts,
      batchId: widenedBatchId,
      observationManifest: manifest,
      observationManifestDigest: sha256Utf8(canonicalJson(manifest)),
    }))
    const seeded = domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]!
    await domain.global.set({
      ...domain.global.get(),
      sessions: {
        ...domain.global.get().sessions,
        [fixtures.sessionBatch.sessionLifecycleKey]: { ...seeded, activeBatchId: widenedBatchId },
      },
    })
    // Carry pointing at the older Turn's evidence is what pulls it back in.
    const carry = {
      summary: '用户正在形成一个可复用流程，但当前结果尚未完成。',
      behaviorSignatureDraft: 'a'.repeat(64),
      evidenceDigests: [earlier.evidenceDigest],
      remainingBatches: 1 as const,
    }
    const cursor = domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]!
    await domain.global.set({
      ...domain.global.get(),
      sessions: {
        ...domain.global.get().sessions,
        [fixtures.sessionBatch.sessionLifecycleKey]: { ...cursor, openExperienceCarry: [carry] },
      },
    })
    const model = client({ result: 'READY', intents: [] })
    let restoredSeen = false
    let restoredFlagged = false
    let windowFlagged = false
    const worker = new BatchDetectorWorker(domain, { client: {
      detect: async input => {
        restoredSeen = input.observations.some(item => item.observationId === earlier.observationId)
        restoredFlagged = input.observations.find(item => item.observationId === earlier.observationId)?.restoredFromCarry === true
        windowFlagged = input.observations.some(item => item.observationId !== earlier.observationId && item.restoredFromCarry === true)
        return model.detect()
      },
    } })

    await worker.runOnce()

    // The precondition matters: without the restored Turn on the wire the test
    // would pass for the wrong reason.
    expect(restoredSeen).toBe(true)
    // The model must be able to tell carry-restored context from this window.
    expect(restoredFlagged).toBe(true)
    expect(windowFlagged).toBe(false)
    expect(domain.sessionBatches.get(widenedBatchId)!.state).toBe('COMMITTED_NONE')
  })

  it('records NONE instead of asking for attention when no Turn in the batch has citable User words', async () => {
    // Real case behind the "语义检测 未完成" report: the only User messages in that
    // session were screenshots. Every Turn ended INCOMPLETE with an empty
    // directUserEvidence, so #evidenceIsBound could never admit the model's answer
    // and each batch surfaced as INVALID_DETECTOR_OUTPUT - "needs attention" for
    // something the User has no way to act on.
    const { domain, fixtures } = await seedFrozenBatch()
    const emptyEvidence: readonly never[] = []
    const facts = {
      ...fixtures.turnObservation,
      directUserEvidence: emptyEvidence,
      evidenceDigest: sha256Utf8(canonicalJson(emptyEvidence)),
      completeness: 'INCOMPLETE' as const,
    }
    const observation = TurnObservationV2Schema.parse({
      ...facts,
      observationId: deriveTurnObservationIdV2(facts),
      contentDigest: deriveTurnObservationContentDigestV2(facts),
    })
    await domain.table('turn_observations').put(observation.observationId, observation)
    const manifest = [{
      observationId: observation.observationId,
      turnStartSeq: observation.turnStartSeq,
      turnEndSeq: observation.turnEndSeq,
      evidenceDigest: observation.evidenceDigest,
      completeness: observation.completeness,
    }]
    await domain.table('session_batches').put(fixtures.sessionBatch.batchId, SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch,
      observationManifest: manifest,
      observationManifestDigest: sha256Utf8(canonicalJson(manifest)),
    }))
    const model = client({
      result: 'READY',
      intents: [{
        persistenceScope: 'PROJECT',
        experienceType: 'WORKFLOW',
        applicabilitySummary: '制作网页小游戏时使用这套流程。',
        keySteps: ['先分析需求', '再设计架构'],
        prohibitions: [],
        evidenceDigests: ['f'.repeat(64)],
        completeness: { status: 'COMPLETE', blockers: [] },
      }],
    })
    const worker = new BatchDetectorWorker(domain, { client: model })

    await worker.runOnce()

    expect(model.calls).toBe(1)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)!.state).toBe('COMMITTED_NONE')
    expect(domain.experienceIntents.size).toBe(0)
  })

  it('fails closed on invalid output and never spends a second call', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const model = client({ result: 'READY', intents: [] })
    const worker = new BatchDetectorWorker(domain, { client: model })
    await worker.runOnce()
    expect(await worker.runOnce()).toBe('IDLE')
    expect(model.calls).toBe(1)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { result: 'NEEDS_ATTENTION', calls: [{ failureCode: 'INVALID_DETECTOR_OUTPUT' }] },
    })
  })

  it('turns a crash-left RESERVED call into OUTCOME_UNKNOWN without calling the model', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const batch = fixtures.sessionBatch
    await domain.table('session_batches').put(batch.batchId, {
      ...batch,
      revision: 2,
      state: 'DETECTION_CLAIMED',
      detector: {
        result: 'NOT_RUN',
        calls: [{
          stage: 'DETECTION', callId: `call_${'c'.repeat(64)}`, ordinal: 1,
          inputDigest: 'd'.repeat(64), provider: batch.routeSnapshot.provider,
          model: batch.routeSnapshot.model, policyVersion: batch.routeSnapshot.policyVersion,
          outcome: 'RESERVED',
        }],
        intentIds: [],
        carry: [],
      },
    })
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, { client: model })
    await worker.recover()
    expect(model.calls).toBe(0)
    expect(domain.sessionBatches.get(batch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { result: 'NEEDS_ATTENTION', calls: [{ outcome: 'OUTCOME_UNKNOWN', failureCode: 'CALL_OUTCOME_UNKNOWN' }] },
    })
  })

  it('fails closed before reserve when a frozen observation is unavailable', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    await domain.table('turn_observations').delete(fixtures.turnObservation.observationId)
    const model = client({ result: 'NONE' })
    const worker = new BatchDetectorWorker(domain, { client: model })
    expect(await worker.runOnce()).toBe('PROCESSED')
    expect(model.calls).toBe(0)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { result: 'NEEDS_ATTENTION', failureCode: 'DETECTOR_INPUT_UNAVAILABLE', calls: [] },
    })
  })

  it('passes the exact frozen route to the detector client', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    let route: unknown
    const worker = new BatchDetectorWorker(domain, {
      client: { detect: async input => { route = input.route; return { result: 'NONE' } } },
    })
    await worker.runOnce()
    expect(route).toEqual(fixtures.sessionBatch.routeSnapshot)
  })

  it('claims the exact projected input that the detector client receives', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    let received: Parameters<BatchDetectorClient['detect']>[0] | undefined
    const model: BatchDetectorClient = {
      projectInput: input => ({
        ...input,
        observations: input.observations.map(item => ({ ...item, assistantOutcomeSummary: '' })),
      }),
      detect: async input => {
        received = input
        return { result: 'NONE' }
      },
    }

    await new BatchDetectorWorker(domain, { client: model }).runOnce()

    expect(received).toBeDefined()
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)?.detector.calls[0]?.inputDigest)
      .toBe(sha256Utf8(canonicalJson(received)))
  })

  it('keeps detector evidence within one strict batch budget without adding a model call', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const boundaryCases = [
      {
        boundary: `${'x'.repeat(497)}, Please capture this workflow as a Skill`,
        request: 'Please capture this workflow as a Skill',
      },
      {
        boundary: `${'甲'.repeat(166)}，请把这个流程记录为技能`,
        request: '请把这个流程记录为技能',
      },
    ]
    for (const { boundary, request } of boundaryCases) {
      const requestStartBytes = Buffer.byteLength(boundary.slice(0, boundary.indexOf(request)), 'utf8')
      expect(requestStartBytes).toBeLessThan(512)
      expect(Buffer.byteLength(boundary.slice(0, boundary.indexOf(request) + request.length), 'utf8'))
        .toBeGreaterThan(512)
      expect(isExplicitSaveRequestV1(boundary)).toBe(true)
    }
    const rawExcerpts = [
      `${boundaryCases[0]!.boundary}. ${'irrelevant background. '.repeat(500)}${'Do not save this workflow as a Skill. '.repeat(20)}`,
      `${boundaryCases[1]!.boundary}。${'无关背景。'.repeat(1_500)}${'请解释如何把流程保存成技能。'.repeat(20)}`,
      `${'irrelevant background. '.repeat(500)}Acceptance criteria: typecheck, lint, and all tests pass.`,
      `${'irrelevant background. '.repeat(500)}Required steps: first inspect, then change, finally read the value back. Only change the target field.`,
      `${'irrelevant background. '.repeat(500)}TRUE_BATCH_TAIL: the user finally corrected the publication directory.`,
    ]
    const observations = rawExcerpts.map((excerpt, index) => {
      const unboundedEvidence = [{
        source: 'USER_DIRECT' as const,
        messageSeq: index + 1,
        excerpt,
        excerptDigest: sha256Utf8(excerpt),
        redactionKinds: [],
        truncated: false,
      }]
      const directUserEvidence = selectBoundedEvidenceRefsV2(
        unboundedEvidence,
        RUN2SKILL_V2_LIMITS.maxObservationEvidenceTotalBytes,
      )
      expect(directUserEvidence.reduce(
        (total, item) => total + Buffer.byteLength(item.excerpt, 'utf8'),
        0,
      )).toBeLessThanOrEqual(RUN2SKILL_V2_LIMITS.maxObservationEvidenceTotalBytes)
      if (index < boundaryCases.length) {
        expect(directUserEvidence.map(item => item.excerpt).join('\n'))
          .toContain(boundaryCases[index]!.request)
      }
      const turnEndSeq = 8 + index
      const turnInstanceDigest = sha256Utf8(`issue-143-turn-${index}`)
      const evidenceDigest = sha256Utf8(canonicalJson(directUserEvidence))
      const content = {
        outcomeKind: fixtures.turnObservation.outcomeKind,
        assistantOutcomeSummary: fixtures.turnObservation.assistantOutcomeSummary,
        toolOutcomeSummary: fixtures.turnObservation.toolOutcomeSummary,
        routeObservation: fixtures.turnObservation.routeObservation,
        completeness: 'COMPLETE' as const,
        explicitSaveRequested: index < boundaryCases.length,
        scopeBinding: fixtures.turnObservation.scopeBinding,
        evidenceDigest,
      }
      return TurnObservationV2Schema.parse({
        ...fixtures.turnObservation,
        turn: index + 1,
        turnStartSeq: turnEndSeq - 1,
        turnEndSeq,
        turnInstanceDigest,
        observationId: deriveTurnObservationIdV2({
          sessionLifecycleKey: fixtures.turnObservation.sessionLifecycleKey,
          turnEndSeq,
          turnInstanceDigest,
        }),
        directUserEvidence,
        evidenceDigest,
        explicitSaveRequested: index < boundaryCases.length,
        contentDigest: deriveTurnObservationContentDigestV2(content),
      })
    })
    const observationManifest = observations.map(item => ({
      observationId: item.observationId,
      turnStartSeq: item.turnStartSeq,
      turnEndSeq: item.turnEndSeq,
      evidenceDigest: item.evidenceDigest,
      completeness: item.completeness,
    }))
    const batchFacts = {
      sessionLifecycleKey: fixtures.sessionBatch.sessionLifecycleKey,
      firstTurnEndSeq: observations[0]!.turnEndSeq,
      lastTurnEndSeq: observations.at(-1)!.turnEndSeq,
      detectorPolicyVersion: fixtures.sessionBatch.detectorPolicyVersion,
    }
    const batch = SessionBatchV2Schema.parse({
      ...fixtures.sessionBatch,
      ...batchFacts,
      batchId: deriveSessionBatchIdV2(batchFacts),
      observationManifest,
      observationManifestDigest: sha256Utf8(canonicalJson(observationManifest)),
    })
    domain.turnObservations.clear()
    for (const observation of observations) domain.turnObservations.set(observation.observationId, observation)
    domain.sessionBatches.clear()
    domain.sessionBatches.set(batch.batchId, batch)
    const global = domain.global.get()
    await domain.global.set({
      ...global,
      sessions: {
        [batch.sessionLifecycleKey]: {
          ...global.sessions[batch.sessionLifecycleKey]!,
          observedThroughTurnEndSeq: batch.lastTurnEndSeq,
          activeBatchId: batch.batchId,
        },
      },
    })
    let received: Parameters<BatchDetectorClient['detect']>[0] | undefined
    const model = {
      calls: 0,
      detect: async (input: Parameters<BatchDetectorClient['detect']>[0]) => {
        model.calls += 1
        received = input
        return { result: 'NONE' as const }
      },
    }
    const worker = new BatchDetectorWorker(domain, { client: model })

    await worker.runOnce()

    const evidenceBytes = received?.observations
      .flatMap(item => item.directUserEvidence)
      .reduce((total, item) => total + Buffer.byteLength(item.excerpt, 'utf8'), 0) ?? 0
    const selectedText = received?.observations.flatMap(item => item.directUserEvidence)
      .map(item => item.excerpt).join('\n') ?? ''
    expect(model.calls).toBe(1)
    expect(evidenceBytes).toBeLessThanOrEqual(RUN2SKILL_V2_LIMITS.maxBatchEvidenceTotalBytes)
    expect(selectedText).toContain(boundaryCases[0]!.request)
    expect(selectedText).toContain(boundaryCases[1]!.request)
    expect(selectedText).toContain('Do not save this workflow as a Skill')
    expect(selectedText).toContain('Acceptance criteria')
    expect(selectedText).toContain('first inspect, then change, finally read the value back')
    expect(selectedText).toContain('Only change the target field')
    expect(selectedText).toContain('TRUE_BATCH_TAIL')
  })

  it('fails a minimum-envelope projection closed without invoking the detector', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    let calls = 0
    const failure = Object.assign(new Error('minimum envelope is too large'), {
      code: 'INPUT_BUDGET_EXCEEDED',
    })
    const worker = new BatchDetectorWorker(domain, {
      client: {
        projectInput: () => { throw failure },
        detect: async () => {
          calls += 1
          return { result: 'NONE' }
        },
      },
    })

    await expect(worker.runOnce()).resolves.toBe('PROCESSED')

    expect(calls).toBe(0)
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: {
        failureCode: 'INPUT_BUDGET_EXCEEDED',
        calls: [{ outcome: 'FAILED', failureCode: 'INPUT_BUDGET_EXCEEDED' }],
      },
    })
  })

  it('rejects whitespace-only READY semantics', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const worker = new BatchDetectorWorker(domain, { client: client({
      result: 'READY',
      intents: [{
        persistenceScope: 'PROJECT', experienceType: 'WORKFLOW', applicabilitySummary: '   ',
        keySteps: ['\t'], prohibitions: [],
        evidenceDigests: [fixtures.turnObservation.evidenceDigest],
        completeness: { status: 'COMPLETE', blockers: [] },
      }],
    }) })
    await worker.runOnce()
    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION', detector: { failureCode: 'INVALID_DETECTOR_OUTPUT' },
    })
  })

  it('preserves prior carry when the detector call fails', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const carry = [{
      summary: '尚未完成的既有经验', behaviorSignatureDraft: 'e'.repeat(64),
      evidenceDigests: [fixtures.turnObservation.evidenceDigest], remainingBatches: 1 as const,
    }]
    const global = domain.global.get()
    await domain.global.set({
      ...global,
      sessions: {
        ...global.sessions,
        [fixtures.sessionBatch.sessionLifecycleKey]: {
          ...global.sessions[fixtures.sessionBatch.sessionLifecycleKey]!, openExperienceCarry: carry,
        },
      },
    })
    const worker = new BatchDetectorWorker(domain, {
      client: { detect: async () => { throw new Error('offline') } },
    })
    await worker.runOnce()
    expect(domain.global.get().sessions[fixtures.sessionBatch.sessionLifecycleKey]?.openExperienceCarry).toEqual(carry)
  })

  it('preserves a bounded model failure code instead of collapsing it to MODEL_CALL_FAILED', async () => {
    const { domain, fixtures } = await seedFrozenBatch()
    const failure = Object.assign(new Error('timed out'), { code: 'MODEL_TIMEOUT' })
    const worker = new BatchDetectorWorker(domain, {
      client: { detect: async () => { throw failure } },
    })

    await worker.runOnce()

    expect(domain.sessionBatches.get(fixtures.sessionBatch.batchId)).toMatchObject({
      state: 'NEEDS_ATTENTION',
      detector: { failureCode: 'MODEL_TIMEOUT', calls: [{ failureCode: 'MODEL_TIMEOUT' }] },
    })
  })
})
