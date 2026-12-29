/**
 * What the settings surface can honestly say about one project's learning.
 *
 * The plugin already knows how to collect knowledge across Sessions for a
 * *prompt* (known-experiences.ts), but the surface never showed it: the observe
 * summary hardcoded `learning` to four zeroes, so "this project learned N things
 * from M Sessions" was unanswerable. This module answers exactly that, from the
 * tables, without inventing a second definition of "learned".
 *
 * Two deliberate choices:
 * - Counts come from Intent status, not from batch states. A batch that froze
 *   before its baseline existed is a capture fact, not a learning outcome.
 * - Workspace is resolved the same way known-experiences.ts resolves it — by
 *   following the Intent's evidence refs to the first PROJECT-bound
 *   observation. Using a second rule here would let the surface and the prompt
 *   disagree about which project an experience belongs to.
 */
import { ExperienceIntentV2Schema, SessionBatchV2Schema, TurnObservationV2Schema } from '../../domain/v2/schemas.js'
import type { ExperienceIntentV2, SessionBatchV2, TurnObservationV2 } from '../../domain/v2/schemas.js'

/** Intent states that mean "Run2Skill already owns this experience". */
const LEARNED_STATUSES: ReadonlySet<string> = new Set([
  'RUN2SKILL_OWNED',
  'RECALLING',
  'COVERAGE_READY',
  'COVERAGE_ANALYZING',
  'COVERED',
  'COVERED_NEEDS_CONFIRMATION',
  'COVERAGE_RETRY_AUTHORIZED',
  'CREATE_AUTHORIZED',
  'MERGE_AUTHORIZED',
  'GENERATING',
  'PROPOSAL_READY',
])

/** Intent states that mean "the user has to look at this". */
const ATTENTION_STATUSES: ReadonlySet<string> = new Set(['NEEDS_ATTENTION', 'NEEDS_CONFIRMATION'])

/** Intent states that mean "still in flight, nothing to report yet". */
const ANALYZING_STATUSES: ReadonlySet<string> = new Set(['PENDING', 'IN_PROGRESS', 'WAITING_FOR_QUIESCENCE'])

export interface ProjectLearningV1 {
  /** Experience Intents attributed to this project. */
  readonly intents: number
  /** Distinct Sessions those Intents came from. */
  readonly sessions: number
  /** Intents whose state means Run2Skill already owns the experience. */
  readonly learned: number
  /** Intents waiting on a user decision. */
  readonly needsAttention: number
  /** Intents still being worked on. */
  readonly analyzing: number
  /**
   * Behaviour signatures this project learned that at least one *other*
   * project independently learned too. Zero is the honest answer while a
   * machine has only ever run one project for long enough to teach anything.
   */
  readonly corroborated: number
}

/** Batches for one project, with the failure that matters for each count. */
/**
 * Machine-wide Intent counts for the observe summary.
 *
 * The summary used to hardcode these four fields to zero, which is why the
 * settings surface could never show that anything had been learned. They are
 * machine-wide on purpose: `observe-summary` is a global view and has no
 * workspace to scope to. Per-project numbers come from
 * `summarizeProjectLearningV1` through the `learning/project-summary` endpoint.
 */
export function countIntentsV1(sources: ProjectLearningSources): {
  readonly analyzing: number
  readonly learned: number
  readonly needsAttention: number
} {
  const { intents } = parseStore(sources)
  let learned = 0
  let needsAttention = 0
  let analyzing = 0
  for (const intent of intents) {
    if (LEARNED_STATUSES.has(intent.status)) learned += 1
    else if (ATTENTION_STATUSES.has(intent.status)) needsAttention += 1
    else if (ANALYZING_STATUSES.has(intent.status)) analyzing += 1
  }
  return { analyzing, learned, needsAttention }
}

export interface ProjectCaptureHealthV1 {
  readonly batches: number
  /** Batches frozen with a complete baseline — the only ones a detector may act on. */
  readonly withBaseline: number
  /** Batches the detector could not even reach a model for. */
  readonly routeUnavailable: number
  /** Batches rejected because the model's answer was unusable. */
  readonly invalidDetectorOutput: number
}

export interface ProjectLearningSources {
  /** Every Experience Intent in the store, as stored values. */
  readonly intents: Iterable<readonly [string, unknown]>
  /** Every Turn observation in the store, as stored values. */
  readonly observations: Iterable<readonly [string, unknown]>
  /** Every frozen Session batch in the store, as stored values. */
  readonly batches: Iterable<readonly [string, unknown]>
  /**
   * Parsers, injectable for the same reason known-experiences.ts injects them:
   * the rules under test are the attribution and counting rules, not the schema.
   * Production passes nothing and gets the real schemas.
   */
  readonly parseIntent?: (value: unknown) => ExperienceIntentV2
  readonly parseObservation?: (value: unknown) => TurnObservationV2
  readonly parseBatch?: (value: unknown) => SessionBatchV2
}

function projectWorkspaceOf(observation: TurnObservationV2): string | undefined {
  const binding = observation.scopeBinding
  return binding?.status === 'PROJECT' ? binding.workspaceId : undefined
}

/**
 * Same walk as known-experiences.ts: the first cited observation that carries a
 * PROJECT binding decides the workspace. Order matters, because an Intent may
 * cite Turns from more than one Session and the first one is the one the
 * detector saw the experience in.
 */
function workspaceOfIntent(
  intent: ExperienceIntentV2,
  observations: ReadonlyMap<string, TurnObservationV2>,
): string | undefined {
  for (const ref of intent.evidenceRefs) {
    const observation = observations.get(ref.observationId)
    if (observation === undefined) continue
    const workspaceId = projectWorkspaceOf(observation)
    if (workspaceId !== undefined) return workspaceId
  }
  return undefined
}

interface ParsedStore {
  readonly observations: Map<string, TurnObservationV2>
  readonly batches: SessionBatchV2[]
  readonly intents: ExperienceIntentV2[]
}

function parseStore(sources: ProjectLearningSources): ParsedStore {
  const parseObservation = sources.parseObservation
    ?? ((value: unknown) => TurnObservationV2Schema.parse(value))
  const parseBatch = sources.parseBatch
    ?? ((value: unknown) => SessionBatchV2Schema.parse(value))
  const parseIntent = sources.parseIntent
    ?? ((value: unknown) => ExperienceIntentV2Schema.parse(value))
  const observations = new Map<string, TurnObservationV2>()
  for (const [key, raw] of sources.observations) {
    try {
      observations.set(key, parseObservation(raw))
    } catch {
      continue
    }
  }
  const batches: SessionBatchV2[] = []
  for (const [, raw] of sources.batches) {
    try {
      batches.push(parseBatch(raw))
    } catch {
      continue
    }
  }
  const intents: ExperienceIntentV2[] = []
  for (const [, raw] of sources.intents) {
    try {
      intents.push(parseIntent(raw))
    } catch {
      continue
    }
  }
  return { observations, batches, intents }
}

/**
 * One project's learning numbers, plus how much of it another project can
 * corroborate. Every count is derived from the stored Intents, so the surface
 * and the detector prompt cannot drift apart.
 */
export function summarizeProjectLearningV1(
  workspaceId: string,
  sources: ProjectLearningSources,
): ProjectLearningV1 {
  const store = parseStore(sources)
  const sessions = new Set<string>()
  const signatures = new Map<string, Set<string>>()
  let intents = 0
  let learned = 0
  let needsAttention = 0
  let analyzing = 0

  for (const intent of store.intents) {
    const workspace = workspaceOfIntent(intent, store.observations)
    if (workspace === undefined) continue

    // Track every workspace that learned this behaviour, so corroboration is
    // counted from the whole store rather than from this project's slice.
    const owners = signatures.get(intent.behaviorSignature) ?? new Set<string>()
    owners.add(workspace)
    signatures.set(intent.behaviorSignature, owners)
    if (workspace !== workspaceId) continue

    intents += 1
    if (intent.sessionLifecycleKey.length > 0) sessions.add(intent.sessionLifecycleKey)
    if (LEARNED_STATUSES.has(intent.status)) learned += 1
    else if (ATTENTION_STATUSES.has(intent.status)) needsAttention += 1
    else if (ANALYZING_STATUSES.has(intent.status)) analyzing += 1
  }

  let corroborated = 0
  for (const owners of signatures.values()) {
    if (owners.size < 2 || !owners.has(workspaceId)) continue
    corroborated += 1
  }

  return { intents, sessions: sessions.size, learned, needsAttention, analyzing, corroborated }
}

/**
 * Batch health for one project. Kept separate from learning counts because the
 * two answer different questions: a project can have hundreds of captured Turns
 * and still have learned nothing, and reporting one number would hide that.
 */
export function summarizeCaptureHealthV1(
  workspaceId: string,
  sources: ProjectLearningSources,
): ProjectCaptureHealthV1 {
  const store = parseStore(sources)
  const workspaceOfSession = new Map<string, string>()
  for (const observation of store.observations.values()) {
    const workspace = projectWorkspaceOf(observation)
    if (workspace !== undefined) workspaceOfSession.set(observation.sessionLifecycleKey, workspace)
  }

  let batches = 0
  let withBaseline = 0
  let routeUnavailable = 0
  let invalidDetectorOutput = 0
  for (const batch of store.batches) {
    if (workspaceOfSession.get(batch.sessionLifecycleKey) !== workspaceId) continue
    batches += 1
    if (batch.batchManifestBaseline.complete) withBaseline += 1
    const code = batch.detector.failureCode
    if (code === 'ROUTE_UNAVAILABLE') routeUnavailable += 1
    else if (code === 'INVALID_DETECTOR_OUTPUT') invalidDetectorOutput += 1
  }

  return { batches, withBaseline, routeUnavailable, invalidDetectorOutput }
}
