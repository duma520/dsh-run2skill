import { describe, expect, it } from 'vitest'
import {
  summarizeCaptureHealthV1,
  summarizeProjectLearningV1,
} from '../src/application/detection/project-learning.js'

const SESSION_A = `sl_${'1'.repeat(64)}`
const SESSION_B = `sl_${'2'.repeat(64)}`
const WORKSPACE_A = 'ws-alpha'
const WORKSPACE_B = 'ws-beta'

const SIGNATURE_A = 'c'.repeat(64)
const SIGNATURE_B = 'd'.repeat(64)

/**
 * These tests pin the attribution and counting rules, not schema validation, so
 * the fixtures carry only the fields the summary reads and the parsers are
 * identity functions. Production passes nothing and gets the real schemas.
 */
function observation(
  sessionLifecycleKey: string,
  workspaceId: string | undefined,
): Record<string, unknown> {
  return {
    sessionLifecycleKey,
    scopeBinding: workspaceId === undefined
      ? { status: 'UNRESOLVED', reason: 'NO_CWD' }
      : { status: 'PROJECT', workspaceId },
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
    sessionLifecycleKey: SESSION_A,
    evidenceRefs: [{ observationId }],
    ...overrides,
  }
}

function batch(
  sessionLifecycleKey: string,
  complete: boolean,
  failureCode?: string,
): Record<string, unknown> {
  return {
    sessionLifecycleKey,
    batchManifestBaseline: { complete },
    detector: { failureCode },
  }
}

function sources(
  intents: Record<string, unknown>[],
  observations: Record<string, unknown>[],
  batches: Record<string, unknown>[] = [],
) {
  const observationsById = new Map<string, unknown>()
  observations.forEach((item, index) => { observationsById.set(`obs_${index}`, item) })
  return {
    intents: intents.map((item, index) => [`intent_${index}`, item] as const),
    observations: [...observationsById],
    batches: batches.map((item, index) => [`batch_${index}`, item] as const),
    parseIntent: (value: unknown) => value as never,
    parseObservation: (value: unknown) => value as never,
    parseBatch: (value: unknown) => value as never,
  }
}

describe('project-level learning summary', () => {
  it('counts only Intents attributed to the project being asked about', () => {
    const store = sources(
      [
        intent(SIGNATURE_A, 'obs_0'),
        intent(SIGNATURE_B, 'obs_1', { sessionLifecycleKey: SESSION_B }),
        intent(SIGNATURE_A, 'obs_2', { sessionLifecycleKey: SESSION_B }),
      ],
      [
        observation(SESSION_A, WORKSPACE_A),
        observation(SESSION_B, WORKSPACE_A),
        observation(SESSION_B, WORKSPACE_B),
      ],
    )

    const summary = summarizeProjectLearningV1(WORKSPACE_A, store)

    // The third Intent cites a Turn bound to workspace B, so it belongs to B.
    expect(summary.intents).toBe(2)
    // SESSION_A and SESSION_B both taught this project something.
    expect(summary.sessions).toBe(2)
    expect(summarizeProjectLearningV1(WORKSPACE_B, store).intents).toBe(1)
  })

  it('reports zero Sessions for a project that taught nothing', () => {
    // The main project on this machine really is in this state: 151 recorded
    // Sessions, 0 Intents. Reporting 151 would describe capture, not learning.
    const store = sources(
      [intent(SIGNATURE_A, 'obs_0')],
      [observation(SESSION_A, WORKSPACE_B)],
    )

    expect(summarizeProjectLearningV1(WORKSPACE_A, store)).toMatchObject({
      intents: 0,
      sessions: 0,
      learned: 0,
    })
  })

  it('splits Intents by what still needs a human', () => {
    const store = sources(
      [
        intent(SIGNATURE_A, 'obs_0', { status: 'PROPOSAL_READY' }),
        intent(SIGNATURE_B, 'obs_0', { status: 'NEEDS_ATTENTION' }),
        intent(SIGNATURE_A, 'obs_0', { status: 'NEEDS_CONFIRMATION' }),
        intent(SIGNATURE_A, 'obs_0', { status: 'WAITING_FOR_QUIESCENCE' }),
      ],
      [observation(SESSION_A, WORKSPACE_A)],
    )

    expect(summarizeProjectLearningV1(WORKSPACE_A, store)).toMatchObject({
      learned: 1,
      needsAttention: 2,
      analyzing: 1,
    })
  })

  it('counts corroboration only when a second project learned the same behaviour', () => {
    const onlyThis = sources(
      [intent(SIGNATURE_A, 'obs_0')],
      [observation(SESSION_A, WORKSPACE_A)],
    )
    expect(summarizeProjectLearningV1(WORKSPACE_A, onlyThis).corroborated).toBe(0)

    // Same signature, learned independently by two projects. This is the state
    // the cross-project promotion gate waits for; today's real store has none.
    const shared = sources(
      [intent(SIGNATURE_A, 'obs_0'), intent(SIGNATURE_A, 'obs_1')],
      [observation(SESSION_A, WORKSPACE_A), observation(SESSION_B, WORKSPACE_B)],
    )
    expect(summarizeProjectLearningV1(WORKSPACE_A, shared).corroborated).toBe(1)
    expect(summarizeProjectLearningV1(WORKSPACE_B, shared).corroborated).toBe(1)
  })

  it('does not credit corroboration to a project that did not learn the behaviour', () => {
    const store = sources(
      [intent(SIGNATURE_A, 'obs_0'), intent(SIGNATURE_A, 'obs_1')],
      [observation(SESSION_A, WORKSPACE_B), observation(SESSION_B, WORKSPACE_A)],
    )

    // Signature is shared by A and B, so both see corroborated=1; a third
    // project that never learned it must stay at 0.
    expect(summarizeProjectLearningV1('ws-gamma', store).corroborated).toBe(0)
  })

  it('skips Intents whose evidence cannot be resolved instead of guessing', () => {
    const store = sources(
      [intent(SIGNATURE_A, 'obs_missing')],
      [observation(SESSION_A, WORKSPACE_A)],
    )

    expect(summarizeProjectLearningV1(WORKSPACE_A, store)).toMatchObject({
      intents: 0,
      sessions: 0,
    })
  })
})

describe('project-level capture health', () => {
  it('separates batches that have a baseline from those the detector never reached', () => {
    const store = sources(
      [],
      [observation(SESSION_A, WORKSPACE_A), observation(SESSION_B, WORKSPACE_A)],
      [
        batch(SESSION_A, true),
        batch(SESSION_A, false, 'ROUTE_UNAVAILABLE'),
        batch(SESSION_B, false, 'INVALID_DETECTOR_OUTPUT'),
        batch(SESSION_B, false, 'DETECTOR_COMMIT_FAILED'),
      ],
    )

    expect(summarizeCaptureHealthV1(WORKSPACE_A, store)).toEqual({
      batches: 4,
      withBaseline: 1,
      routeUnavailable: 1,
      invalidDetectorOutput: 1,
    })
  })

  it('ignores batches from Sessions belonging to another project', () => {
    const store = sources(
      [],
      [observation(SESSION_A, WORKSPACE_A), observation(SESSION_B, WORKSPACE_B)],
      [batch(SESSION_A, true), batch(SESSION_B, true)],
    )

    expect(summarizeCaptureHealthV1(WORKSPACE_A, store).batches).toBe(1)
  })
})
