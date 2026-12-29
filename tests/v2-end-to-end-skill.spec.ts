import { describe, expect, it, vi } from 'vitest'
import { createDshV2PipelineRuntime } from '../src/host/v2-pipeline.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../src/domain/observe/signal-key.js'
import type { DshSessionEvent, DshSessionHeader } from '../src/adapters/dsh-session/types.js'
import { GlobalV2Schema, deriveProposalCatalogMutationAnchorV2 } from '../src/domain/v2/index.js'
import { createMemoryRun2skillV2Domain } from './support/memory-run2skill-v2-domain.js'

const CREATED_AT = 1_725_000_000_000
const IDLE_MS = 30 * 60_000
const CWD = 'D:\\workspace'
const header: DshSessionHeader = { version: 1, id: 'session-e2e', createdAt: CREATED_AT, cwd: CWD }

const ROOT_DIGEST = '1'.repeat(64)
const RUNTIME_DIGEST = '2'.repeat(64)
const RECEIPT_DIGEST = '3'.repeat(64)
const CATALOG_EPOCH = 1

function lifecycleKey(): string {
  return deriveSessionLifecycleKey({
    rootSessionId: header.id,
    sessionCreatedAt: header.createdAt,
    sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
  })
}

function turnEvents(turn: number): DshSessionEvent[] {
  const base = turn * 10
  return [
    { type: 'turn/start', seq: base, time: CREATED_AT + base, data: { turn } },
    {
      type: 'request/header', seq: base + 1, time: CREATED_AT + base + 1,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
    },
    {
      type: 'user/message', seq: base + 2, time: CREATED_AT + base + 2,
      data: {
        id: `user-${turn}`, source: { kind: 'user' },
        content: [{ type: 'text', text: `第 ${turn + 1} 步：先确认再改动，改完要自检。` }],
      },
    },
    {
      type: 'assistant/message', seq: base + 3, time: CREATED_AT + base + 3,
      data: {
        turn,
        message: {
          id: `assistant-${turn}`, role: 'assistant', source: { kind: 'assistant' },
          content: [{ type: 'text', text: `已按「先确认再改动」完成第 ${turn + 1} 步并自检。` }],
        },
      },
    },
    { type: 'turn/end', seq: base + 4, time: CREATED_AT + base + 4, data: { turn, reason: { kind: 'completed' } } },
  ]
}

describe('v2 end-to-end Skill production', () => {
  it('turns five observed Turns into one pending Skill proposal', async () => {
    const domain = createMemoryRun2skillV2Domain()
    domain.global.set(GlobalV2Schema.parse({
      ...domain.global.get(),
      proposalCatalogEpoch: CATALOG_EPOCH,
      proposalCatalogLastMutation: deriveProposalCatalogMutationAnchorV2({
        ownerId: 'e2e-catalog',
        kind: 'LEGACY',
        inputCatalogEpoch: CATALOG_EPOCH - 1,
      }),
    }))

    let now = CREATED_AT
    let timerCallback: (() => void) | undefined
    let timerDelay: number | undefined
    const stageCalls: string[] = []
    let ownershipCalls = 0
    let generationCalls = 0

    const runtime = createDshV2PipelineRuntime(domain, {
      now: () => now,
      internalTimer: {
        set: (callback, delay) => {
          timerCallback = callback
          timerDelay = delay
          return callback
        },
        clear: () => {
          timerCallback = undefined
          timerDelay = undefined
        },
      },
      llm: {
        resolveModelInfo: async () => ({ context: { contextWindow: 32_000 }, defaultMaxTokens: 4_096 }),
        stream: async function * (options) {
          const system = options.system
          const emit = function * (output: string) {
            yield { type: 'block-start' as const, index: 0, blockType: 'text' }
            yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: output } }
            yield { type: 'usage' as const, usage: { inputTokens: 20, outputTokens: 10 } }
            yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          }
          if (system.includes('Choose exactly one result')) {
            stageCalls.push('DETECTION')
            const evidenceDigest = [...domain.turnObservations.values()].at(-1)!.evidenceDigest
            yield * emit(JSON.stringify({
              result: 'READY',
              intents: [{
                persistenceScope: 'PROJECT',
                experienceType: 'CONSTRAINT',
                applicabilitySummary: '在本仓库改动代码前先确认目标，改完必须自检。',
                keySteps: ['先与用户确认要改的位置', '改动后运行自检命令'],
                prohibitions: ['不要未确认就大范围重构'],
                evidenceDigests: [evidenceDigest],
                completeness: { status: 'COMPLETE', blockers: [] },
              }],
            }))
            return
          }
          if (system.includes('Generate one complete Skill')) {
            stageCalls.push('GENERATION')
            generationCalls += 1
            yield * emit(JSON.stringify({
              name: 'confirm-before-editing',
              description: '改动前先确认目标，改完必须自检。',
              whenToUse: '在本仓库修改代码时使用。',
              content: '# 先确认再改动\n\n## 适用\n\n在本仓库修改代码时使用。\n\n## 步骤\n\n1. 先与用户确认要改的位置。\n2. 改动后运行自检命令。\n\n## 禁止\n\n- 不要未确认就大范围重构。\n',
            }))
            return
          }
          throw new Error(`unexpected stage: ${system.slice(0, 60)}`)
        },
      },
      baseline: {
        capture: async () => ({
          observedAt: new Date(CREATED_AT - 1).toISOString(),
          rootManifestDigest: ROOT_DIGEST,
          runtimeCatalogDigest: RUNTIME_DIGEST,
          complete: true,
          ownershipCandidates: [],
        }),
      },
      activity: {
        // Every Turn is a fresh observation, so the quiescence fence must agree
        // with the cursor the coordinator has already advanced to.
        observe: async () => {
          const cursor = Object.values(domain.global.get().sessions)[0]
          return {
            complete: true,
            activeAgent: false,
            durableLatestTurnEndSeq: cursor?.observedThroughTurnEndSeq ?? 0,
            durableOpenTurn: false,
            activityRevision: 'stable-activity',
          }
        },
      },
      ownership: {
        observe: async ({ batch, inputDigest }) => {
          ownershipCalls += 1
          return {
            status: 'OBSERVED',
            inputDigest,
            observedAfterTurnEndSeq: batch.lastTurnEndSeq,
            observedAt: new Date(Date.parse(batch.createdAt) + 1_000).toISOString(),
            endManifest: {
              rootManifestDigest: ROOT_DIGEST,
              runtimeCatalogDigest: RUNTIME_DIGEST,
              complete: true,
            },
            catalogComplete: true,
            toolEvidenceComplete: true,
            agentActivity: 'NONE',
            changedCandidates: [],
          }
        },
      },
      catalog: {
        recall: {
          snapshot: async () => ({
            complete: true,
            runtimeCatalogDigest: ROOT_DIGEST,
            pendingCatalogDigest: RUNTIME_DIGEST,
            catalogEpoch: CATALOG_EPOCH,
            catalogMutationReceiptDigest: RECEIPT_DIGEST,
            summaries: [],
          }),
          read: async () => undefined,
        },
        generation: {
          // The commit path advances the catalog epoch by one and excludes the
          // freshly sealed proposal from the pending catalog, so the snapshot
          // has to move with it or every result is rejected as stale.
          snapshot: async ({ intent }) => {
            const sealed = intent.generation.sealedResult
            return {
              complete: true,
              runtimeCatalogDigest: sealed?.runtimeCatalogDigest ?? ROOT_DIGEST,
              pendingCatalogDigest: sealed === undefined ? RUNTIME_DIGEST : '4'.repeat(64),
              externalPendingDigest: sealed?.externalPendingDigest ?? RUNTIME_DIGEST,
              catalogEpoch: sealed?.outcomeCatalogEpoch ?? CATALOG_EPOCH,
              catalogMutationReceiptDigest: sealed?.mutationReceiptDigest ?? RECEIPT_DIGEST,
            }
          },
          read: async () => undefined,
        },
      },
    })

    await runtime.start()
    await runtime.prepareSessionWindow(lifecycleKey())

    const events: DshSessionEvent[] = []
    const workspace = {
      resolve: async () => ({ status: 'BOUND' as const, workspaceId: 'workspace-1', canonicalPath: CWD }),
    }
    for (let turn = 0; turn < 5; turn += 1) {
      now = CREATED_AT + turn * 10 + 4
      events.push(...turnEvents(turn))
      await runtime.observeTurn(header, events, turn * 10 + 4, workspace)
    }

    // The baseline must have survived the whole window: an incomplete one is what
    // used to stop every batch before ownership could even look at it.
    const batch = [...domain.sessionBatches.values()][0]
    expect(batch?.batchManifestBaseline).toMatchObject({ complete: true, rootManifestDigest: ROOT_DIGEST })

    expect(timerDelay).toBe(IDLE_MS)
    now += IDLE_MS
    timerCallback?.()

    await vi.waitFor(() => expect(generationCalls).toBe(1), { timeout: 10_000 })
    await runtime.settle()

    const intent = [...domain.experienceIntents.values()][0]
    // The whole chain has to be visible in one assertion: a Skill only becomes a
    // proposal when ownership, recall, coverage and generation all agreed on the
    // same batch, and that is exactly what has never once happened on a real
    // machine. Asserting only the final status would hide which stage broke.
    expect({
      stageCalls,
      ownershipCalls,
      generationCalls,
      status: intent?.status,
      recall: intent?.recall.state,
      coverage: intent?.coverage.state,
      generation: intent?.generation.state,
      lineages: domain.proposalLineages.size,
    }).toEqual({
      stageCalls: ['DETECTION', 'GENERATION'],
      ownershipCalls: 1,
      generationCalls: 1,
      status: 'PROPOSAL_READY',
      recall: 'COMPLETE',
      coverage: 'CREATE',
      generation: 'PROPOSAL_READY',
      lineages: 1,
    })
    expect(intent?.status).toBe('PROPOSAL_READY')
    expect(domain.proposalLineages.size).toBe(1)
    const lineage = [...domain.proposalLineages.values()][0]
    // ProposalLineageV2 is a union of the imported legacy shape and the native
    // one; narrowing on origin keeps this readable and fails loudly if a legacy
    // lineage ever appears here, which would mean the native path never ran.
    if (lineage?.origin !== 'RUN2SKILL_V2') throw new Error('expected a native lineage')
    expect(lineage.proposalRevisions.length).toBe(1)
    expect(lineage.proposalRevisions[0]?.body.name).toBe('confirm-before-editing')

    await runtime.dispose()
  })
})

describe('v2 end-to-end Skill production across batch windows', () => {
  // The single-batch case above only proves the happy path. On a real machine the
  // plugin is loaded into a session that already has Turns, so the first window
  // can miss its pre-turn boundary; what decides whether the product ever
  // produces anything is whether the NEXT window recovers, because every batch
  // after the first inherits whatever the coordinator left on the cursor.
  it('recovers a complete baseline on the second window after the first one missed its boundary', async () => {
    const domain = createMemoryRun2skillV2Domain()
    domain.global.set(GlobalV2Schema.parse({
      ...domain.global.get(),
      proposalCatalogEpoch: CATALOG_EPOCH,
      proposalCatalogLastMutation: deriveProposalCatalogMutationAnchorV2({
        ownerId: 'e2e-catalog',
        kind: 'LEGACY',
        inputCatalogEpoch: CATALOG_EPOCH - 1,
      }),
    }))

    let now = CREATED_AT
    let timerCallback: (() => void) | undefined
    let timerDelay: number | undefined
    const stageCalls: string[] = []
    const baselineCaptures: boolean[] = []

    const runtime = createDshV2PipelineRuntime(domain, {
      now: () => now,
      internalTimer: {
        set: (callback, delay) => {
          timerCallback = callback
          timerDelay = delay
          return callback
        },
        clear: () => {
          timerCallback = undefined
          timerDelay = undefined
        },
      },
      llm: {
        resolveModelInfo: async () => ({ context: { contextWindow: 32_000 }, defaultMaxTokens: 4_096 }),
        stream: async function * (options) {
          const system = options.system
          const emit = function * (output: string) {
            yield { type: 'block-start' as const, index: 0, blockType: 'text' }
            yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: output } }
            yield { type: 'usage' as const, usage: { inputTokens: 20, outputTokens: 10 } }
            yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          }
          if (system.includes('Choose exactly one result')) {
            const evidenceDigest = [...domain.turnObservations.values()].at(-1)!.evidenceDigest
            const ordinal = domain.experienceIntents.size + 1
            stageCalls.push(`DETECTION-${ordinal}`)
            yield * emit(JSON.stringify({
              result: 'READY',
              intents: [{
                persistenceScope: 'PROJECT',
                experienceType: 'CONSTRAINT',
                applicabilitySummary: `第 ${ordinal} 条：改动前先确认，改完必须自检。`,
                keySteps: ['先确认改动位置', '改完运行自检'],
                prohibitions: ['不要未确认就大范围重构'],
                evidenceDigests: [evidenceDigest],
                completeness: { status: 'COMPLETE', blockers: [] },
              }],
            }))
            return
          }
          if (system.includes('Generate one complete Skill')) {
            stageCalls.push('GENERATION')
            yield * emit(JSON.stringify({
              name: `confirm-before-editing-${stageCalls.filter(c => c === 'GENERATION').length}`,
              description: '改动前先确认目标，改完必须自检。',
              whenToUse: '在本仓库修改代码时使用。',
              content: '# 先确认再改动\n\n## 适用\n\n在本仓库修改代码时使用。\n\n## 步骤\n\n1. 先与用户确认要改的位置。\n2. 改动后运行自检命令。\n',
            }))
            return
          }
          throw new Error(`unexpected stage: ${system.slice(0, 60)}`)
        },
      },
      baseline: {
        capture: async () => {
          baselineCaptures.push(true)
          return {
            observedAt: new Date(CREATED_AT - 1).toISOString(),
            rootManifestDigest: ROOT_DIGEST,
            runtimeCatalogDigest: RUNTIME_DIGEST,
            complete: true,
            ownershipCandidates: [],
          }
        },
      },
      activity: {
        observe: async () => {
          const cursor = Object.values(domain.global.get().sessions)[0]
          return {
            complete: true,
            activeAgent: false,
            durableLatestTurnEndSeq: cursor?.observedThroughTurnEndSeq ?? 0,
            durableOpenTurn: false,
            activityRevision: 'stable-activity',
          }
        },
      },
      ownership: {
        observe: async ({ batch, inputDigest }) => ({
          status: 'OBSERVED',
          inputDigest,
          observedAfterTurnEndSeq: batch.lastTurnEndSeq,
          observedAt: new Date(Date.parse(batch.createdAt) + 1_000).toISOString(),
          endManifest: {
            rootManifestDigest: ROOT_DIGEST,
            runtimeCatalogDigest: RUNTIME_DIGEST,
            complete: true,
          },
          catalogComplete: true,
          toolEvidenceComplete: true,
          agentActivity: 'NONE',
          changedCandidates: [],
        }),
      },
      catalog: {
        recall: {
          snapshot: async () => ({
            complete: true,
            runtimeCatalogDigest: ROOT_DIGEST,
            pendingCatalogDigest: RUNTIME_DIGEST,
            catalogEpoch: CATALOG_EPOCH,
            catalogMutationReceiptDigest: RECEIPT_DIGEST,
            summaries: [],
          }),
          read: async () => undefined,
        },
        generation: {
          snapshot: async ({ intent }) => {
            const sealed = intent.generation.sealedResult
            return {
              complete: true,
              runtimeCatalogDigest: sealed?.runtimeCatalogDigest ?? ROOT_DIGEST,
              pendingCatalogDigest: sealed === undefined ? RUNTIME_DIGEST : '4'.repeat(64),
              externalPendingDigest: sealed?.externalPendingDigest ?? RUNTIME_DIGEST,
              catalogEpoch: sealed?.outcomeCatalogEpoch ?? CATALOG_EPOCH,
              catalogMutationReceiptDigest: sealed?.mutationReceiptDigest ?? RECEIPT_DIGEST,
            }
          },
          read: async () => undefined,
        },
      },
    })

    await runtime.start()

    const events: DshSessionEvent[] = []
    const workspace = {
      resolve: async () => ({ status: 'BOUND' as const, workspaceId: 'workspace-1', canonicalPath: CWD }),
    }
    const observeTurn = async (turn: number) => {
      now = CREATED_AT + turn * 10 + 4
      events.push(...turnEvents(turn))
      await runtime.observeTurn(header, events, turn * 10 + 4, workspace)
    }

    // Window one: the plugin is loaded with no history, so the boundary is real.
    await runtime.prepareSessionWindow(lifecycleKey())
    for (let turn = 0; turn < 5; turn += 1) await observeTurn(turn)

    expect(timerDelay).toBe(IDLE_MS)
    now += IDLE_MS
    timerCallback?.()

    // Detection advances the detected cursor, which moves the window start and is
    // what makes the stored baseline unusable for the next window.
    await vi.waitFor(() => expect(stageCalls).toContain('DETECTION-1'), { timeout: 10_000 })
    await runtime.settle()
    const first = [...domain.sessionBatches.values()][0]
    expect(first?.batchManifestBaseline).toMatchObject({ complete: true })
    const capturesAfterFirstWindow = baselineCaptures.length

    // A fresh Turn arrives. Its pre-step is the only moment at which the next
    // window can be described honestly, so the host calls prepareSessionWindow
    // here — after the cursor already moved, before the turn is observed.
    await runtime.prepareSessionWindow(lifecycleKey())
    expect(baselineCaptures.length).toBe(capturesAfterFirstWindow + 1)

    for (let turn = 5; turn < 10; turn += 1) await observeTurn(turn)

    expect(timerDelay).toBe(IDLE_MS)
    now += IDLE_MS
    timerCallback?.()
    await vi.waitFor(() => expect(stageCalls).toContain('DETECTION-2'), { timeout: 10_000 })
    await runtime.settle()

    const batches = [...domain.sessionBatches.values()].sort((l, r) => l.firstTurnEndSeq - r.firstTurnEndSeq)
    // This is the assertion that matters: the second batch must carry a complete
    // baseline, otherwise every window after the first is dead on arrival and the
    // product can never learn anything past its very first batch.
    expect(batches.map(batch => batch.batchManifestBaseline.complete)).toEqual([true, true])
    // turnEvents() places turn N's end event at t * 10 + 4, so five Turns run
    // 4..44 and the next five 54..94.
    expect(batches.map(batch => batch.lastTurnEndSeq)).toEqual([44, 94])
    expect(domain.experienceIntents.size).toBe(2)

    await runtime.dispose()
  })
})

describe('v2 late-loaded plugin', () => {
  // What actually happens on a real machine: the plugin is enabled while a
  // session already has Turns behind it, so the very first window can never be
  // captured at its pre-turn boundary. That first window is allowed to fail —
  // what must not happen is the failure poisoning every later window.
  it('still produces a Skill from the second window when the first one was never capturable', async () => {
    const domain = createMemoryRun2skillV2Domain()
    domain.global.set(GlobalV2Schema.parse({
      ...domain.global.get(),
      proposalCatalogEpoch: CATALOG_EPOCH,
      proposalCatalogLastMutation: deriveProposalCatalogMutationAnchorV2({
        ownerId: 'e2e-catalog',
        kind: 'LEGACY',
        inputCatalogEpoch: CATALOG_EPOCH - 1,
      }),
    }))

    let now = CREATED_AT
    let timerCallback: (() => void) | undefined
    let timerDelay: number | undefined
    const stageCalls: string[] = []

    const runtime = createDshV2PipelineRuntime(domain, {
      now: () => now,
      internalTimer: {
        set: (callback, delay) => {
          timerCallback = callback
          timerDelay = delay
          return callback
        },
        clear: () => {
          timerCallback = undefined
          timerDelay = undefined
        },
      },
      llm: {
        resolveModelInfo: async () => ({ context: { contextWindow: 32_000 }, defaultMaxTokens: 4_096 }),
        stream: async function * (options) {
          const system = options.system
          const emit = function * (output: string) {
            yield { type: 'block-start' as const, index: 0, blockType: 'text' }
            yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: output } }
            yield { type: 'usage' as const, usage: { inputTokens: 20, outputTokens: 10 } }
            yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          }
          if (system.includes('Choose exactly one result')) {
            const evidenceDigest = [...domain.turnObservations.values()].at(-1)!.evidenceDigest
            const ordinal = stageCalls.filter(call => call.startsWith('DETECTION')).length + 1
            stageCalls.push(`DETECTION-${ordinal}`)
            yield * emit(JSON.stringify({
              result: 'READY',
              intents: [{
                persistenceScope: 'PROJECT',
                experienceType: 'CONSTRAINT',
                applicabilitySummary: `第 ${ordinal} 条：改动前先确认，改完必须自检。`,
                keySteps: ['先确认改动位置', '改完运行自检'],
                prohibitions: ['不要未确认就大范围重构'],
                evidenceDigests: [evidenceDigest],
                completeness: { status: 'COMPLETE', blockers: [] },
              }],
            }))
            return
          }
          if (system.includes('Generate one complete Skill')) {
            stageCalls.push('GENERATION')
            yield * emit(JSON.stringify({
              name: `confirm-before-editing-${stageCalls.filter(call => call === 'GENERATION').length}`,
              description: '改动前先确认目标，改完必须自检。',
              whenToUse: '在本仓库修改代码时使用。',
              content: '# 先确认再改动\n\n## 适用\n\n在本仓库修改代码时使用。\n\n## 步骤\n\n1. 先与用户确认要改的位置。\n2. 改动后运行自检命令。\n',
            }))
            return
          }
          throw new Error(`unexpected stage: ${system.slice(0, 60)}`)
        },
      },
      baseline: {
        capture: async () => ({
          observedAt: new Date(CREATED_AT - 1).toISOString(),
          rootManifestDigest: ROOT_DIGEST,
          runtimeCatalogDigest: RUNTIME_DIGEST,
          complete: true,
          ownershipCandidates: [],
        }),
      },
      activity: {
        observe: async () => {
          const cursor = Object.values(domain.global.get().sessions)[0]
          return {
            complete: true,
            activeAgent: false,
            durableLatestTurnEndSeq: cursor?.observedThroughTurnEndSeq ?? 0,
            durableOpenTurn: false,
            activityRevision: 'stable-activity',
          }
        },
      },
      ownership: {
        observe: async ({ batch, inputDigest }) => ({
          status: 'OBSERVED',
          inputDigest,
          observedAfterTurnEndSeq: batch.lastTurnEndSeq,
          observedAt: new Date(Date.parse(batch.createdAt) + 1_000).toISOString(),
          endManifest: {
            rootManifestDigest: ROOT_DIGEST,
            runtimeCatalogDigest: RUNTIME_DIGEST,
            complete: true,
          },
          catalogComplete: true,
          toolEvidenceComplete: true,
          agentActivity: 'NONE',
          changedCandidates: [],
        }),
      },
      catalog: {
        recall: {
          snapshot: async () => ({
            complete: true,
            runtimeCatalogDigest: ROOT_DIGEST,
            pendingCatalogDigest: RUNTIME_DIGEST,
            catalogEpoch: CATALOG_EPOCH,
            catalogMutationReceiptDigest: RECEIPT_DIGEST,
            summaries: [],
          }),
          read: async () => undefined,
        },
        generation: {
          snapshot: async ({ intent }) => {
            const sealed = intent.generation.sealedResult
            return {
              complete: true,
              runtimeCatalogDigest: sealed?.runtimeCatalogDigest ?? ROOT_DIGEST,
              pendingCatalogDigest: sealed === undefined ? RUNTIME_DIGEST : '4'.repeat(64),
              externalPendingDigest: sealed?.externalPendingDigest ?? RUNTIME_DIGEST,
              catalogEpoch: sealed?.outcomeCatalogEpoch ?? CATALOG_EPOCH,
              catalogMutationReceiptDigest: sealed?.mutationReceiptDigest ?? RECEIPT_DIGEST,
            }
          },
          read: async () => undefined,
        },
      },
    })

    await runtime.start()

    const events: DshSessionEvent[] = []
    const workspace = {
      resolve: async () => ({ status: 'BOUND' as const, workspaceId: 'workspace-1', canonicalPath: CWD }),
    }
    const observeTurn = async (turn: number) => {
      now = CREATED_AT + turn * 10 + 4
      events.push(...turnEvents(turn))
      await runtime.observeTurn(header, events, turn * 10 + 4, workspace)
    }

    // Window one is captured with no prepareSessionWindow at all, which is what a
    // late plugin load looks like: the coordinator freezes a batch whose baseline
    // could not honestly describe the time before the window.
    for (let turn = 0; turn < 5; turn += 1) await observeTurn(turn)
    // The next wake has to be the idle window itself; anything else would mean
    // the window was frozen for a different reason than running out of activity.
    expect(timerDelay).toBe(IDLE_MS)
    now += IDLE_MS
    timerCallback?.()

    await vi.waitFor(() => expect(stageCalls).toContain('DETECTION-1'), { timeout: 10_000 })
    await runtime.settle()

    const first = [...domain.sessionBatches.values()][0]
    expect(first?.batchManifestBaseline.complete).toBe(false)
    // The first window produced nothing, which is expected and not the bug: no
    // honest baseline means ownership must refuse to decide.
    expect([...domain.experienceIntents.values()].map(intent => intent.status)).toEqual(['NEEDS_CONFIRMATION'])

    // From here on the plugin is running, so every pre-step can prepare the next
    // window properly. This is the part that has to work for the product to be
    // usable at all after a restart or a late enable.
    await runtime.prepareSessionWindow(lifecycleKey())
    for (let turn = 5; turn < 10; turn += 1) await observeTurn(turn)
    expect(timerDelay).toBe(IDLE_MS)
    now += IDLE_MS
    timerCallback?.()

    await vi.waitFor(() => expect(stageCalls).toContain('DETECTION-2'), { timeout: 10_000 })
    await runtime.settle()

    const batches = [...domain.sessionBatches.values()].sort((l, r) => l.firstTurnEndSeq - r.firstTurnEndSeq)
    expect(batches.map(batch => batch.batchManifestBaseline.complete)).toEqual([false, true])
    const second = domain.experienceIntents.size
    expect(second).toBe(2)
    const statuses = [...domain.experienceIntents.values()]
      .sort((l, r) => l.createdAt.localeCompare(r.createdAt))
      .map(intent => intent.status)
    // The recovered window is the whole point: it has to reach a proposal on its
    // own even though the window before it was permanently unusable.
    expect(statuses.at(-1)).toBe('PROPOSAL_READY')

    await runtime.dispose()
  })
})
