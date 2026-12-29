import { describe, expect, it } from 'vitest'
import {
  KNOWN_EXPERIENCE_LIMITS,
  collectKnownExperiencesV1,
} from '../src/application/detection/known-experiences.js'

const CURRENT_SESSION = `sl_${'1'.repeat(64)}`
const OTHER_SESSION = `sl_${'2'.repeat(64)}`
const THIRD_SESSION = `sl_${'3'.repeat(64)}`
const WORKSPACE_A = 'ws-alpha'
const WORKSPACE_B = 'ws-beta'

/**
 * The collector only reads a handful of fields, so these fixtures stay small on
 * purpose. The production parser is the real schema - these tests are about the
 * grouping and promotion rules, not about schema validation.
 */
function observation(
  sessionLifecycleKey: string,
  workspaceId: string | undefined,
): Record<string, unknown> {
  return {
    sessionLifecycleKey,
    scopeBinding: workspaceId === undefined
      ? { status: 'UNRESOLVED', reason: 'NO_CWD' }
      : { status: 'PROJECT', workspaceId, scopeIdentityDigest: 'a'.repeat(64) },
  }
}

function intent(
  behaviorSignature: string,
  observationId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    status: 'RUN2SKILL_OWNED',
    behaviorSignature,
    experienceType: 'WORKFLOW',
    applicabilitySummary: '默认摘要',
    keySteps: ['第一步'],
    evidenceRefs: [{
      observationId,
      sessionLifecycleKey: CURRENT_SESSION,
      turnEndSeq: 10,
      evidenceDigest: 'b'.repeat(64),
    }],
    ...overrides,
  }
}

function collect(
  intents: Record<string, unknown>[],
  observations: Record<string, unknown>[],
  currentWorkspaceId: string | undefined = WORKSPACE_A,
) {
  const byId = new Map<string, unknown>()
  observations.forEach((item, index) => { byId.set(`obs_${index}`, item) })
  return collectKnownExperiencesV1({
    intents: intents.map((item, index) => [`intent_${index}`, item] as const),
    readObservation: observationId => byId.get(observationId),
    parseIntent: value => value as never,
    parseObservation: value => value as never,
    sessionLifecycleKey: CURRENT_SESSION,
    currentWorkspaceId,
  })
}

const SIGNATURE_A = 'c'.repeat(64)
const SIGNATURE_B = 'd'.repeat(64)

describe('cross-Session context for the detection stage', () => {
  it('offers this project’s own learned experience to a narrow Session batch', () => {
    const result = collect(
      [intent(SIGNATURE_A, 'obs_0', { applicabilitySummary: '改完代码要先跑类型检查' })],
      [observation(OTHER_SESSION, WORKSPACE_A)],
    )

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      applicabilitySummary: '改完代码要先跑类型检查',
      sameProject: true,
      projectCount: 1,
    })
  })

  it('reports nothing when the batch has no project binding', () => {
    // USER scope and unresolved scopes cannot be attributed to a project, so
    // there is no "this project" to hold context for. Built directly because a
    // default parameter would swallow an explicit `undefined`.
    const result = collectKnownExperiencesV1({
      intents: [['intent_0', intent(SIGNATURE_A, 'obs_0')]],
      readObservation: observationId => (
        observationId === 'obs_0' ? observation(OTHER_SESSION, WORKSPACE_A) : undefined
      ),
      parseIntent: value => value as never,
      parseObservation: value => value as never,
      sessionLifecycleKey: CURRENT_SESSION,
      currentWorkspaceId: undefined,
    })

    expect(result).toEqual([])
  })

  it('ignores experience whose own evidence carries no project binding', () => {
    expect(collect(
      [intent(SIGNATURE_A, 'obs_0')],
      [observation(OTHER_SESSION, undefined)],
    )).toEqual([])
  })

  it('promotes a pattern only once two unrelated projects learned it', () => {
    const single = collect(
      [intent(SIGNATURE_A, 'obs_0')],
      [observation(OTHER_SESSION, WORKSPACE_B)],
    )
    // Learned by one other project only: not this project's context, and not
    // general enough to promote.
    expect(single).toEqual([])

    const promoted = collect(
      [
        intent(SIGNATURE_A, 'obs_0'),
        intent(SIGNATURE_A, 'obs_1'),
      ],
      [
        observation(OTHER_SESSION, WORKSPACE_B),
        observation(THIRD_SESSION, 'ws-gamma'),
      ],
    )
    expect(promoted).toHaveLength(1)
    expect(promoted[0]).toMatchObject({ sameProject: false, projectCount: 2 })
  })

  it('counts each workspace once however many Sessions repeated the pattern', () => {
    const result = collect(
      [
        intent(SIGNATURE_A, 'obs_0'),
        intent(SIGNATURE_A, 'obs_1'),
      ],
      [
        observation(OTHER_SESSION, WORKSPACE_B),
        observation(THIRD_SESSION, WORKSPACE_B),
      ],
    )
    // Same workspace twice is still one project - repetition inside one project
    // is a habit, not independent confirmation.
    expect(result).toEqual([])
  })

  it('ignores experience that has not cleared ownership arbitration', () => {
    const result = collect(
      [intent(SIGNATURE_A, 'obs_0', { status: 'NEEDS_CONFIRMATION' })],
      [observation(OTHER_SESSION, WORKSPACE_A)],
    )
    expect(result).toEqual([])
  })

  it('merges repeats of one behaviour and keeps the fullest description', () => {
    const result = collect(
      [
        intent(SIGNATURE_A, 'obs_0', { applicabilitySummary: '短' }),
        intent(SIGNATURE_A, 'obs_1', {
          applicabilitySummary: '完整描述的版本，包含适用场景与验证方式',
          keySteps: ['先读代码', '再改', '最后读回核验'],
        }),
      ],
      [observation(OTHER_SESSION, WORKSPACE_A), observation(THIRD_SESSION, WORKSPACE_A)],
    )

    expect(result).toHaveLength(1)
    expect(result[0]?.applicabilitySummary).toBe('完整描述的版本，包含适用场景与验证方式')
    expect(result[0]?.keySteps).toEqual(['先读代码', '再改', '最后读回核验'])
  })

  it('puts this project ahead of promoted patterns and trims long prose', () => {
    const longSummary = '很长'.repeat(KNOWN_EXPERIENCE_LIMITS.maxSummaryChars)
    const result = collect(
      [
        intent(SIGNATURE_A, 'obs_0', { applicabilitySummary: longSummary }),
        intent(SIGNATURE_B, 'obs_1', { applicabilitySummary: '别处学到的通用做法' }),
        intent(SIGNATURE_B, 'obs_2', { applicabilitySummary: '别处学到的通用做法' }),
      ],
      [
        observation(OTHER_SESSION, WORKSPACE_A),
        observation(THIRD_SESSION, WORKSPACE_B),
        observation(`sl_${'4'.repeat(64)}`, 'ws-gamma'),
      ],
    )

    expect(result[0]).toMatchObject({ sameProject: true })
    expect(result[0]?.applicabilitySummary.length).toBeLessThanOrEqual(KNOWN_EXPERIENCE_LIMITS.maxSummaryChars)
    expect(result[1]).toMatchObject({ sameProject: false, projectCount: 2 })
  })

  it('skips unreadable rows instead of failing the whole context', () => {
    const result = collectKnownExperiencesV1({
      intents: [
        ['intent_bad', { notAnIntent: true }],
        ['intent_good', intent(SIGNATURE_A, 'obs_0')],
      ],
      readObservation: observationId => (
        observationId === 'obs_0' ? observation(OTHER_SESSION, WORKSPACE_A) : undefined
      ),
      parseIntent: value => {
        if (!('behaviorSignature' in (value as object))) throw new Error('malformed')
        return value as never
      },
      parseObservation: value => value as never,
      sessionLifecycleKey: CURRENT_SESSION,
      currentWorkspaceId: WORKSPACE_A,
    })

    expect(result).toHaveLength(1)
  })

  it('caps how many entries ride inside the prompt', () => {
    const intents = Array.from({ length: KNOWN_EXPERIENCE_LIMITS.maxEntries + 5 }, (_, index) => (
      intent(`${index.toString(16).padStart(64, '0')}`, `obs_${index}`)
    ))
    const observations = intents.map(() => observation(OTHER_SESSION, WORKSPACE_A))

    expect(collect(intents, observations)).toHaveLength(KNOWN_EXPERIENCE_LIMITS.maxEntries)
  })

  it('stops scanning instead of walking an unbounded Intent table', () => {
    let reads = 0
    collectKnownExperiencesV1({
      intents: Array.from({ length: KNOWN_EXPERIENCE_LIMITS.maxIntentsScanned + 50 }, (_, index) => (
        [`intent_${index}`, intent(SIGNATURE_A, 'obs_missing')] as const
      )),
      readObservation: () => { reads += 1; return undefined },
      parseIntent: value => value as never,
      parseObservation: value => value as never,
      sessionLifecycleKey: CURRENT_SESSION,
      currentWorkspaceId: WORKSPACE_A,
    })

    expect(reads).toBeLessThanOrEqual(KNOWN_EXPERIENCE_LIMITS.maxIntentsScanned)
  })
})
