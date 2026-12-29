import { z } from 'zod'
import { Run2skillV2GlobalStore } from '../../adapters/dsh-storage/v2-global-store.js'
import type { Run2skillV2Domain } from '../../adapters/dsh-storage/v2-types.js'
import { canonicalJson } from '../../domain/learn/identity.js'
import { sha256Utf8 } from '../../domain/observe/hashing.js'
import { collectKnownExperiencesV1, type KnownExperienceV1 } from './known-experiences.js'
import {
  ExperienceIntentV2Schema,
  SessionBatchV2Schema,
  TurnObservationV2Schema,
  deriveExperienceIntentIdV2,
  deriveBehaviorSignatureV2,
  RUN2SKILL_V2_LIMITS,
  selectBoundedEvidenceRefsV2,
  type ExperienceIntentV2,
  type GlobalV2,
  type SessionBatchV2,
  type TurnObservationV2,
} from '../../domain/v2/index.js'

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const carryOutputSchema = z.object({
  summary: z.string().max(2048).refine(value => value.trim().length > 0),
  behaviorSignatureDraft: sha256Hex,
  evidenceDigests: z.array(sha256Hex).min(1).max(64),
}).strict()
const detectorOutputSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('NONE') }).strict(),
  z.object({ result: z.literal('DEFER'), carry: z.array(carryOutputSchema).min(1).max(3) }).strict(),
  z.object({
    result: z.literal('READY'),
    intents: z.array(z.object({
      persistenceScope: z.enum(['PROJECT', 'USER']),
      experienceType: z.enum(['WORKFLOW', 'CONSTRAINT', 'CORRECTION']),
      applicabilitySummary: z.string().max(2048).refine(value => value.trim().length > 0),
      keySteps: z.array(z.string().max(1024).refine(value => value.trim().length > 0)).min(1).max(16),
      prohibitions: z.array(z.string().max(1024).refine(value => value.trim().length > 0)).max(16),
      evidenceDigests: z.array(sha256Hex).min(1).max(64),
      completeness: z.object({
        status: z.enum(['COMPLETE', 'INCOMPLETE']),
        blockers: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).max(8),
      }).strict(),
    }).strict()).min(1).max(3),
  }).strict(),
])

export type BatchDetectorOutput = z.infer<typeof detectorOutputSchema>

/**
 * Failures that describe the wire, not the batch.
 *
 * Every one of these was observed on a live install and each one killed a batch
 * that could never be retried: NEEDS_ATTENTION is terminal, and a batch's single
 * complete pre-Turn baseline is not something the next Turn can reproduce. A
 * provider that drops a stream once has not told us anything about the Turn it
 * was reading, so the honest response is to ask again - and only then give up.
 *
 * Deliberately absent: MODEL_OUTPUT_TRUNCATED / MODEL_OUTPUT_LIMIT_EXCEEDED
 * (asking again yields the same over-long answer), MODEL_ABORTED (we aborted
 * it), MODEL_TERMINAL_INVALID and INPUT_BUDGET_EXCEEDED (decided by the input,
 * not by the connection).
 */
const detectorRetryableFailureCodes = new Set([
  'MODEL_STREAM_FAILED',
  'MODEL_TIMEOUT',
])

/** One retry: enough to survive a blip, few enough not to stall the queue. */
const DETECTOR_MAX_ATTEMPTS = 2

const detectorModelFailureCodes = new Set([
  'INPUT_BUDGET_EXCEEDED',
  'MODEL_ABORTED',
  'MODEL_OUTPUT_LIMIT_EXCEEDED',
  'MODEL_OUTPUT_TRUNCATED',
  'MODEL_STREAM_FAILED',
  'MODEL_TERMINAL_INVALID',
  'MODEL_TIMEOUT',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function detectorModelFailureCode(error: unknown): string {
  if (!isRecord(error) || typeof error.code !== 'string' || !detectorModelFailureCodes.has(error.code)) {
    return 'MODEL_CALL_FAILED'
  }
  return error.code
}

/**
 * Back off briefly before asking the provider again.
 *
 * Short on purpose: the retry exists to survive a dropped connection, not to
 * wait out a provider incident. A batch stuck behind this call blocks the only
 * detector slot, so a long sleep would convert one failed batch into a stalled
 * queue.
 */
async function sleepBeforeDetectorRetry(attempt: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, attempt * 2_000) })
}

function normalizeDetectorEvidenceDigests(
  value: unknown,
  observations: BatchDetectorInput['observations'],
): unknown {
  if (!Array.isArray(value)) return value
  const observationByDigest = new Map<string, Set<string>>()
  for (const observation of observations) {
    for (const evidence of observation.directUserEvidence) {
      const bound = observationByDigest.get(evidence.excerptDigest) ?? new Set<string>()
      bound.add(observation.evidenceDigest)
      observationByDigest.set(evidence.excerptDigest, bound)
    }
  }
  return value.flatMap((digest) => {
    if (typeof digest !== 'string') return [digest]
    const bound = observationByDigest.get(digest)
    return bound === undefined ? [digest] : [...bound].sort()
  })
}

/**
 * Project harmless provider envelope drift onto the owned detector contract.
 * Unknown evidence remains unknown so the worker's binding guard still fails closed.
 */
function normalizeDetectorOutput(
  raw: unknown,
  observations: BatchDetectorInput['observations'],
): unknown {
  if (!isRecord(raw) || typeof raw.result !== 'string') return raw
  if (raw.result === 'NONE') {
    if ('carry' in raw || 'intents' in raw) return raw
    return { result: raw.result }
  }
  if (raw.result === 'DEFER') {
    if ('intents' in raw || !Array.isArray(raw.carry)) return raw
    return {
      result: raw.result,
      carry: raw.carry.map((item) => {
        if (!isRecord(item)) return item
        return {
          summary: item.summary,
          behaviorSignatureDraft: item.behaviorSignatureDraft,
          evidenceDigests: normalizeDetectorEvidenceDigests(item.evidenceDigests, observations),
        }
      }),
    }
  }
  if (raw.result === 'READY') {
    if ('carry' in raw || !Array.isArray(raw.intents)) return raw
    return {
      result: raw.result,
      intents: raw.intents.map((item) => {
        if (!isRecord(item)) return item
        const completeness = isRecord(item.completeness)
          ? { status: item.completeness.status, blockers: item.completeness.blockers }
          : item.completeness
        return {
          persistenceScope: item.persistenceScope,
          experienceType: item.experienceType,
          applicabilitySummary: item.applicabilitySummary,
          keySteps: item.keySteps,
          prohibitions: item.prohibitions,
          evidenceDigests: normalizeDetectorEvidenceDigests(item.evidenceDigests, observations),
          completeness,
        }
      }),
    }
  }
  return raw
}

export interface BatchDetectorInput {
  readonly batchId: string
  readonly sessionLifecycleKey: string
  readonly triggerReasons: SessionBatchV2['triggerReasons']
  readonly route: SessionBatchV2['routeSnapshot']
  readonly observations: readonly {
    readonly observationId: string
    readonly turnEndSeq: number
    readonly directUserEvidence: TurnObservationV2['directUserEvidence']
    readonly assistantOutcomeSummary: string
    readonly toolOutcomeSummary: TurnObservationV2['toolOutcomeSummary']
    readonly completeness: TurnObservationV2['completeness']
    readonly evidenceDigest: string
    /**
     * Earlier Turns pulled back in solely to explain a carry item. They are not
     * part of this batch's window and cannot be the only citation of a READY
     * Intent (the worker rejects that as INVALID_DETECTOR_OUTPUT). Flagged so
     * the model can tell context from new evidence instead of guessing.
     */
    readonly restoredFromCarry?: boolean
  }[]
  readonly carry: Readonly<NonNullable<ReturnType<Run2skillV2Domain['global']['get']>['sessions'][string]>['openExperienceCarry']>
  /**
   * What this project - and, for patterns independently learned elsewhere, the
   * wider installation - has already turned into reusable experience. Present so
   * one narrow Session batch can be judged with the whole project in view. It is
   * context, never evidence: every citation still has to come from
   * `observations[].evidenceDigest`.
   */
  readonly knownExperiences: readonly KnownExperienceV1[]
}

export interface BatchDetectorClient {
  projectInput?(input: BatchDetectorInput): BatchDetectorInput
  /**
   * Whether the frozen route's provider still has a registered adapter.
   * Optional so lightweight test doubles keep working; absent means usable.
   */
  isRouteAvailable?(route: { readonly provider: string; readonly model: string }): boolean
  detect(input: BatchDetectorInput): Promise<unknown>
}

export interface BatchDetectorWorkerOptions {
  readonly client: BatchDetectorClient
  readonly permitBatch?: (batch: SessionBatchV2) => boolean
  readonly now?: () => number
  /**
   * Called when a model answer is rejected as INVALID_DETECTOR_OUTPUT, with the
   * failing branch named and a bounded excerpt of what the model actually said.
   * Without it the stored batch keeps only a digest of the rejected answer, so
   * "the model returned the wrong shape" and "the model cited evidence it was
   * not allowed to cite" are indistinguishable after the fact - which is what
   * made the 33 historical occurrences of this code undiagnosable.
   */
  readonly onInvalidOutput?: (diagnosis: InvalidDetectorOutputDiagnosis) => void
  /**
   * Called when writing a detector result back to the store throws.
   *
   * Both occurrences of DETECTOR_COMMIT_FAILED on a live install stored the
   * bare code and nothing else, so "the batch moved under us" and "the store
   * rejected the write" looked identical for weeks. The failure code has to
   * stay a stable enum, so the cause goes here instead of into it.
   */
  readonly onCommitFailed?: (diagnosis: DetectorCommitFailure) => void
  /**
   * How long to wait before retrying a provider that dropped the connection.
   * Injectable so a test can assert the retry happened without sleeping.
   */
  readonly retrySleep?: (attempt: number) => Promise<void>
}

export interface DetectorCommitFailure {
  readonly batchId: string
  readonly sessionLifecycleKey: string
  /** What was being written when the store refused it. */
  readonly attempt: 'NONE' | 'OUTPUT'
  readonly detail: string
}

export interface InvalidDetectorOutputDiagnosis {
  readonly batchId: string
  readonly sessionLifecycleKey: string
  readonly callId: string
  /** Which guard rejected the answer. */
  readonly branch: 'SHAPE' | 'EVIDENCE'
  /** Zod issue path + message for SHAPE, or the offending digests for EVIDENCE. */
  readonly detail: string
  /** Bounded, single-line excerpt of the model answer. */
  readonly excerpt: string
}

interface ClaimedBatch {
  readonly batch: SessionBatchV2
  readonly observations: readonly TurnObservationV2[]
  readonly input: BatchDetectorInput
  readonly inputDigest: string
  readonly callId: string
  readonly projectionFailureCode?: string
}

interface RejectedBatch {
  readonly rejectedBatch: SessionBatchV2
}

export class BatchDetectorWorker {
  readonly #global
  readonly #batches
  readonly #observations
  readonly #intents
  readonly #client
  readonly #permitBatch
  readonly #now
  readonly #onInvalidOutput
  readonly #onCommitFailed
  readonly #retrySleep

  constructor(domain: Run2skillV2Domain, options: BatchDetectorWorkerOptions) {
    this.#global = Run2skillV2GlobalStore.for(domain)
    this.#batches = domain.table('session_batches')
    this.#observations = domain.table('turn_observations')
    this.#intents = domain.table('experience_intents')
    this.#client = options.client
    this.#permitBatch = options.permitBatch ?? (() => true)
    this.#now = options.now ?? Date.now
    this.#onInvalidOutput = options.onInvalidOutput
    this.#onCommitFailed = options.onCommitFailed
    this.#retrySleep = options.retrySleep ?? sleepBeforeDetectorRetry
  }

  async runOnce(): Promise<'IDLE' | 'PROCESSED'> {
    await this.#repairCommittedReady()
    const claimed = await this.#claimNext()
    if (claimed === undefined) return 'IDLE'
    if ('rejectedBatch' in claimed) {
      await this.#advanceCursor(claimed.rejectedBatch)
      return 'PROCESSED'
    }
    if (claimed.projectionFailureCode !== undefined) {
      await this.#commitAttention(claimed, 'FAILED', claimed.projectionFailureCode)
      return 'PROCESSED'
    }
    let raw: unknown
    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        raw = await this.#client.detect(claimed.input)
        break
      } catch (error) {
        const code = detectorModelFailureCode(error)
        // A dropped stream or a timeout says nothing about the Turn that was
        // being read, and NEEDS_ATTENTION is terminal, so a single blip used to
        // destroy a batch whose complete pre-Turn baseline can never be
        // recreated. Retry once for the codes that describe the wire.
        if (detectorRetryableFailureCodes.has(code) && attempt < DETECTOR_MAX_ATTEMPTS) {
          try {
            await this.#retrySleep(attempt)
          } catch {}
          continue
        }
        await this.#commitAttention(claimed, 'FAILED', code)
        return 'PROCESSED'
      }
    }
    const outputDigest = this.#outputDigest(raw)
    const parsed = detectorOutputSchema.safeParse(normalizeDetectorOutput(raw, claimed.input.observations))
    if (!parsed.success || !this.#evidenceIsBound(parsed.data, claimed)) {
      // No Turn in this batch carries a User message the User actually wrote
      // (image-only or attachment-only Turns). Nothing the model answers can bind
      // to evidence that does not exist, so this is "nothing to learn here", not
      // "the model misbehaved". Recording it as a NONE result stops the batch from
      // asking the User to look at something they cannot act on.
      // `claimed.input.observations` is not "this window": carry restoration
      // prepends earlier Turns that this batch did not observe. Judging
      // citability from it asked "does any Turn anywhere carry User text",
      // which is not the question the evidence rule answers. On a window of
      // tool-only Turns the restored one made the batch look citable, so the
      // model's READY answer — which can only cite what it was shown — was
      // rejected as INVALID_DETECTOR_OUTPUT and the batch parked in
      // NEEDS_ATTENTION forever. Ask the manifest instead: it lists exactly
      // the Turns this batch owns.
      const manifestSeqs = new Set(claimed.batch.observationManifest.map(item => item.turnEndSeq))
      const citable = claimed.input.observations.some(item => (
        item.directUserEvidence.length > 0 && manifestSeqs.has(item.turnEndSeq)
      ))
      if (citable) {
        this.#reportInvalidOutput(claimed, parsed, raw)
        await this.#commitAttention(claimed, 'SUCCEEDED', 'INVALID_DETECTOR_OUTPUT', outputDigest)
        return 'PROCESSED'
      }
      try {
        await this.#commitOutput(claimed, { result: 'NONE' }, outputDigest)
      } catch (error) {
        this.#reportCommitFailure(claimed, 'NONE', error)
        await this.#commitAttention(claimed, 'SUCCEEDED', 'DETECTOR_COMMIT_FAILED', outputDigest)
      }
      return 'PROCESSED'
    }
    try {
      await this.#commitOutput(claimed, parsed.data, outputDigest)
    } catch (error) {
      this.#reportCommitFailure(claimed, 'OUTPUT', error)
      const current = this.#batches.get(claimed.batch.batchId)
      if (current !== undefined && current.state !== 'DETECTION_CLAIMED') await this.#advanceCursor(current)
      else await this.#commitAttention(claimed, 'SUCCEEDED', 'DETECTOR_COMMIT_FAILED', outputDigest)
    }
    return 'PROCESSED'
  }

  async recover(): Promise<void> {
    const batches = [...this.#batches.entries()]
      .map(([, value]) => SessionBatchV2Schema.parse(value))
      .sort((left, right) => (
        left.sessionLifecycleKey.localeCompare(right.sessionLifecycleKey)
        || left.lastTurnEndSeq - right.lastTurnEndSeq
        || left.batchId.localeCompare(right.batchId)
      ))
    const advances: SessionBatchV2[] = []
    for (const batch of batches) {
      if (batch.state === 'DETECTION_CLAIMED') {
        const call = batch.detector.calls[0]!
        const updated = await this.#batches.update(batch.batchId, current => SessionBatchV2Schema.parse({
          ...current,
          revision: current.revision + 1,
          detector: {
            result: 'NEEDS_ATTENTION',
            failureCode: 'CALL_OUTCOME_UNKNOWN',
            calls: [{ ...call, outcome: 'OUTCOME_UNKNOWN', failureCode: 'CALL_OUTCOME_UNKNOWN' }],
            intentIds: [],
            ...(batch.detector.carry.length === 0 ? {} : { carryDigest: sha256Utf8(canonicalJson(batch.detector.carry)) }),
            carry: batch.detector.carry,
          },
          state: 'NEEDS_ATTENTION',
          updatedAt: this.#isoNow(),
        }))
        await this.#discardStagedIntents(batch.batchId)
        advances.push(updated)
      } else if (['COMMITTED_NONE', 'COMMITTED_DEFER', 'COMMITTED_READY', 'NEEDS_ATTENTION'].includes(batch.state)) {
        if (batch.state === 'COMMITTED_READY') await this.#repairReadyIntents(batch)
        else await this.#discardStagedIntents(batch.batchId)
        advances.push(batch)
      }
    }
    if (advances.length === 0) return
    // All cursor advances of a recovery pass share one global read/write: one
    // full store commit instead of one per terminal batch. Hundreds of batches
    // used to mean hundreds of whole-store rewrites while every other Session's
    // work waited on the same global lock.
    await this.#global.runExclusive(async global => {
      let next = global
      for (const batch of advances) {
        const advanced = this.#applyCursorAdvance(next, batch)
        if (advanced !== undefined) next = advanced
      }
      return next === global ? { value: undefined } : { value: undefined, global: next }
    })
  }

  #claimNext(): Promise<ClaimedBatch | RejectedBatch | undefined> {
    return this.#global.runExclusive<ClaimedBatch | RejectedBatch | undefined>(async current => {
      if (current.purgeJournal !== undefined) return { value: undefined }
      const batch = [...this.#batches.entries()]
        .map(([, value]) => SessionBatchV2Schema.parse(value))
        .filter(value => value.state === 'FROZEN' && this.#permitBatch(value))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.batchId.localeCompare(right.batchId))[0]
      if (batch === undefined) return { value: undefined }
      const cursor = current.sessions[batch.sessionLifecycleKey]
      if (cursor?.activeBatchId !== batch.batchId) throw new Error('Frozen batch is not the active Session batch')
      let observations: TurnObservationV2[]
      try {
        observations = batch.observationManifest.map(entry => {
          const observation = this.#observations.get(entry.observationId)
          if (observation === undefined) throw new Error('Frozen batch observation is unavailable')
          const parsed = TurnObservationV2Schema.parse(observation)
          if (parsed.evidenceDigest !== entry.evidenceDigest || parsed.turnEndSeq !== entry.turnEndSeq) {
            throw new Error('Frozen batch observation identity changed')
          }
          return parsed
        })
      } catch {
        const rejectedBatch = await this.#batches.update(batch.batchId, currentBatch => SessionBatchV2Schema.parse({
          ...currentBatch,
          revision: currentBatch.revision + 1,
          detector: {
            result: 'NEEDS_ATTENTION',
            failureCode: 'DETECTOR_INPUT_UNAVAILABLE',
            calls: [],
            intentIds: [],
            ...(cursor.openExperienceCarry.length === 0
              ? {}
              : { carryDigest: sha256Utf8(canonicalJson(cursor.openExperienceCarry)) }),
            carry: cursor.openExperienceCarry,
          },
          state: 'NEEDS_ATTENTION',
          updatedAt: this.#isoNow(),
        }))
        return { value: { rejectedBatch } }
      }
      // Restore original evidence for pending experiences instead of trusting their summaries alone.
      const carryDigests = new Set(cursor.openExperienceCarry.flatMap(item => item.evidenceDigests))
      const currentIds = new Set(observations.map(item => item.observationId))
      const unique = this.#uniqueEvidenceDigests(batch.sessionLifecycleKey)
      const restored = [...this.#observations.entries()].map(([, item]) => item)
        .filter(item => item.sessionLifecycleKey === batch.sessionLifecycleKey && item.directUserEvidence.length > 0
          && unique.has(item.evidenceDigest) && carryDigests.has(item.evidenceDigest) && !currentIds.has(item.observationId)
          && item.turnEndSeq < batch.firstTurnEndSeq)
        .sort((a, b) => b.turnEndSeq - a.turnEndSeq).slice(0, 16)
        .map(item => TurnObservationV2Schema.parse(item))
      const restoredIds = new Set(restored.map(item => item.observationId))
      observations = [...restored.reverse(), ...observations]
      const boundedEvidence = selectBoundedEvidenceRefsV2(observations.flatMap(item => (
        item.directUserEvidence.map(evidence => ({
          ...evidence,
          observationId: item.observationId,
        }))
      )), RUN2SKILL_V2_LIMITS.maxBatchEvidenceTotalBytes)
      const evidenceByObservation = new Map<string, typeof boundedEvidence>()
      for (const evidence of boundedEvidence) {
        const existing = evidenceByObservation.get(evidence.observationId) ?? []
        existing.push(evidence)
        evidenceByObservation.set(evidence.observationId, existing)
      }
      // Which project is this batch? Its own Turns carry the binding, so no
      // extra lookup is needed.
      const projectBinding = observations
        .map(item => item.scopeBinding)
        .find(binding => binding.status === 'PROJECT')
      const rawInput: BatchDetectorInput = {
        batchId: batch.batchId,
        sessionLifecycleKey: batch.sessionLifecycleKey,
        triggerReasons: batch.triggerReasons,
        route: batch.routeSnapshot,
        observations: observations.map(item => ({
          observationId: item.observationId,
          turnEndSeq: item.turnEndSeq,
          directUserEvidence: (evidenceByObservation.get(item.observationId) ?? []).map(({
            observationId: _observationId,
            ...evidence
          }) => evidence),
          assistantOutcomeSummary: item.assistantOutcomeSummary,
          toolOutcomeSummary: item.toolOutcomeSummary,
          completeness: item.completeness,
          evidenceDigest: item.evidenceDigest,
          ...(restoredIds.has(item.observationId) ? { restoredFromCarry: true } : {}),
        })),
        carry: cursor.openExperienceCarry,
        knownExperiences: collectKnownExperiencesV1({
          intents: this.#intents.entries(),
          // Point lookup, not a full scan: only the observations an Intent cites
          // are parsed, so this stays cheap next to the batch's own reads.
          readObservation: observationId => this.#observations.get(observationId),
          parseIntent: value => ExperienceIntentV2Schema.parse(value),
          parseObservation: value => TurnObservationV2Schema.parse(value),
          sessionLifecycleKey: batch.sessionLifecycleKey,
          currentWorkspaceId: projectBinding?.status === 'PROJECT' ? projectBinding.workspaceId : undefined,
        }),
      }
      let input = rawInput
      let projectionFailureCode: string | undefined
      try {
        input = this.#client.projectInput?.(rawInput) ?? rawInput
      } catch (error) {
        projectionFailureCode = detectorModelFailureCode(error)
      }
      // A FROZEN batch can outlive the provider adapter its route was frozen
      // against (for example after a profile switched model providers). Calling
      // that route then burns a full model-call timeout and records
      // MODEL_STREAM_FAILED, which misleads every later diagnosis. Park the
      // batch as the explicit route-unavailable attention instead - the same
      // terminal shape the coordinator writes when capture finds no route.
      const routeUsable = batch.routeSnapshot.failureCode !== undefined
        || this.#client.isRouteAvailable?.({
          provider: batch.routeSnapshot.provider,
          model: batch.routeSnapshot.model,
        }) !== false
      if (!routeUsable) {
        const unavailable = await this.#batches.update(batch.batchId, currentBatch => {
          if (currentBatch.state !== 'FROZEN') throw new Error('Batch was concurrently claimed')
          return SessionBatchV2Schema.parse({
            ...currentBatch,
            revision: currentBatch.revision + 1,
            routeSnapshot: {
              provider: 'unavailable',
              model: 'unavailable',
              policyVersion: 'route-unavailable-v1',
              maxInputBytes: 1,
              maxOutputBytes: 1,
              failureCode: 'ROUTE_UNAVAILABLE',
            },
            detector: {
              result: 'NEEDS_ATTENTION',
              failureCode: 'ROUTE_UNAVAILABLE',
              calls: [],
              intentIds: [],
              ...(cursor.openExperienceCarry.length === 0
                ? {}
                : { carryDigest: sha256Utf8(canonicalJson(cursor.openExperienceCarry)) }),
              carry: cursor.openExperienceCarry,
            },
            state: 'NEEDS_ATTENTION',
            updatedAt: this.#isoNow(),
          })
        })
        return { value: { rejectedBatch: unavailable } }
      }
      const inputDigest = sha256Utf8(canonicalJson(input))
      const callId = `call_${sha256Utf8(canonicalJson({
        batchId: batch.batchId,
        inputDigest,
        policyVersion: batch.routeSnapshot.policyVersion,
        ordinal: 1,
      }))}`
      const claimed = await this.#batches.update(batch.batchId, currentBatch => {
        if (currentBatch.state !== 'FROZEN') throw new Error('Batch was concurrently claimed')
        return SessionBatchV2Schema.parse({
          ...currentBatch,
          revision: currentBatch.revision + 1,
          detector: {
            result: 'NOT_RUN',
            calls: [{
              stage: 'DETECTION',
              callId,
              ordinal: 1,
              inputDigest,
              provider: batch.routeSnapshot.provider,
              model: batch.routeSnapshot.model,
              policyVersion: batch.routeSnapshot.policyVersion,
              outcome: 'RESERVED',
            }],
            intentIds: [],
            ...(cursor.openExperienceCarry.length === 0
              ? {}
              : { carryDigest: sha256Utf8(canonicalJson(cursor.openExperienceCarry)) }),
            carry: cursor.openExperienceCarry,
          },
          state: 'DETECTION_CLAIMED',
          updatedAt: this.#isoNow(),
        })
      })
      return {
        value: {
          batch: claimed,
          observations,
          input,
          inputDigest,
          callId,
          ...(projectionFailureCode === undefined ? {} : { projectionFailureCode }),
        },
      }
    })
  }

  async #commitOutput(claimed: ClaimedBatch, output: BatchDetectorOutput, outputDigest: string): Promise<void> {
    const now = this.#isoNow()
    const intentIds: string[] = []
    let carry: SessionBatchV2['detector']['carry'] = []
    let state: SessionBatchV2['state']
    if (output.result === 'READY') {
      for (const [index, item] of output.intents.entries()) {
        const intent = this.#materializeIntent(claimed, item, index + 1, now)
        const existing = this.#intents.get(intent.intentId)
        if (existing !== undefined && canonicalJson(existing) !== canonicalJson(intent)) {
          throw new Error('Experience Intent identity conflict')
        }
        if (existing === undefined) await this.#intents.put(intent.intentId, intent)
        intentIds.push(intent.intentId)
      }
      state = 'COMMITTED_READY'
    } else if (output.result === 'DEFER') {
      carry = output.carry.flatMap(item => {
        const evidenceDigests = [...new Set(item.evidenceDigests)].sort()
        const prior = claimed.input.carry.find(existing => (
          existing.behaviorSignatureDraft === item.behaviorSignatureDraft
          || existing.evidenceDigests.some(digest => evidenceDigests.includes(digest))
        ))
        // An item whose two extra batches are spent has to become an Intent or be
        // dropped - the model is told exactly that. But a model that simply hands
        // it back (or re-phrases it, so the evidence match keeps finding it) must
        // not be able to wedge the Session: throwing here sent the whole batch to
        // NEEDS_ATTENTION, which is terminal, while the expired item stayed on the
        // cursor. The next batch then failed the same way, and the Session could
        // never produce anything again. Dropping it spends the lifetime as
        // designed: "not learned" is a real outcome, "stuck forever" is not.
        if (prior?.remainingBatches === 0) return []
        return [{
          ...item,
          evidenceDigests,
          remainingBatches: prior === undefined ? 2 as const : (prior.remainingBatches - 1) as 0 | 1,
        }]
      })
      state = carry.length === 0 ? 'COMMITTED_NONE' : 'COMMITTED_DEFER'
    } else {
      state = 'COMMITTED_NONE'
    }
    // Derived from `state`, not copied from the model's answer: dropping every
    // expired carry item turns a DEFER into a COMMITTED_NONE, and the batch
    // schema requires the recorded result to describe the state it actually
    // reached.
    const result = state === 'COMMITTED_READY' ? 'READY' as const
      : state === 'COMMITTED_DEFER' ? 'DEFER' as const
        : 'NONE' as const
    const terminal = await this.#batches.update(claimed.batch.batchId, current => {
      this.#assertClaim(current, claimed)
      return SessionBatchV2Schema.parse({
        ...current,
        revision: current.revision + 1,
        detector: {
          result,
          calls: [{ ...current.detector.calls[0]!, outcome: 'SUCCEEDED', outputDigest }],
          ...(carry.length === 0 ? {} : { carryDigest: sha256Utf8(canonicalJson(carry)) }),
          carry,
          intentIds,
        },
        state,
        updatedAt: now,
      })
    })
    if (terminal.state === 'COMMITTED_READY') await this.#repairReadyIntents(terminal)
    await this.#advanceCursor(terminal)
  }

  async #commitAttention(
    claimed: ClaimedBatch,
    outcome: 'SUCCEEDED' | 'FAILED',
    failureCode: string,
    outputDigest?: string,
  ): Promise<void> {
    const current = this.#batches.get(claimed.batch.batchId)
    if (current === undefined || current.state !== 'DETECTION_CLAIMED') return
    const terminal = await this.#batches.update(claimed.batch.batchId, latest => {
      this.#assertClaim(latest, claimed)
      return SessionBatchV2Schema.parse({
        ...latest,
        revision: latest.revision + 1,
        detector: {
          result: 'NEEDS_ATTENTION',
          failureCode,
          calls: [{
            ...latest.detector.calls[0]!,
            outcome,
            ...(outputDigest === undefined ? {} : { outputDigest }),
            failureCode,
          }],
          intentIds: [],
          ...(claimed.input.carry.length === 0
            ? {}
            : { carryDigest: sha256Utf8(canonicalJson(claimed.input.carry)) }),
          carry: claimed.input.carry,
        },
        state: 'NEEDS_ATTENTION',
        updatedAt: this.#isoNow(),
      })
    })
    await this.#discardStagedIntents(terminal.batchId)
    await this.#advanceCursor(terminal)
  }

  #materializeIntent(
    claimed: ClaimedBatch,
    output: Extract<BatchDetectorOutput, { result: 'READY' }>['intents'][number],
    ordinal: number,
    now: string,
  ): ExperienceIntentV2 {
    const evidenceDigests = [...new Set(output.evidenceDigests)].sort()
    const behaviorSignature = deriveBehaviorSignatureV2(output)
    const intentId = deriveExperienceIntentIdV2({
      sessionLifecycleKey: claimed.batch.sessionLifecycleKey,
      behaviorSignature,
      evidenceDigests,
      detectorPolicyVersion: claimed.batch.detectorPolicyVersion,
    })
    const evidenceRefs = claimed.observations
      .filter(item => evidenceDigests.includes(item.evidenceDigest))
      .map(item => ({
        observationId: item.observationId,
        sessionLifecycleKey: item.sessionLifecycleKey,
        turnEndSeq: item.turnEndSeq,
        evidenceDigest: item.evidenceDigest,
      }))
    return ExperienceIntentV2Schema.parse({
      schemaVersion: 1,
      revision: 1,
      intentId,
      batchId: claimed.batch.batchId,
      ordinal,
      sessionLifecycleKey: claimed.batch.sessionLifecycleKey,
      detectorPolicyVersion: claimed.batch.detectorPolicyVersion,
      persistenceScope: output.persistenceScope,
      explicitSave: claimed.batch.triggerReasons.includes('EXPLICIT'),
      experienceType: output.experienceType,
      applicabilitySummary: output.applicabilitySummary.trim(),
      keySteps: output.keySteps.map(step => step.trim()),
      prohibitions: output.prohibitions.map(item => item.trim()),
      behaviorSignature,
      evidenceRefs,
      evidenceDigests,
      completeness: output.completeness,
      quiescence: {
        state: 'WAITING',
        batchLastTurnEndSeq: claimed.batch.lastTurnEndSeq,
        requiredIdleMs: RUN2SKILL_V2_LIMITS.sessionIdleMs,
      },
      ownership: { state: 'NOT_STARTED' },
      recall: { state: 'NOT_STARTED', complete: false, summaryScanComplete: false, candidates: [] },
      coverage: { state: 'NOT_STARTED', retryUsed: false },
      generation: { state: 'NOT_STARTED', userRetryUsed: false, staleRefreshUsed: false, receipts: [] },
      stageCalls: [],
      reasonReceipts: [],
      status: 'DETECTOR_STAGED',
      createdAt: now,
      updatedAt: now,
    })
  }

  #evidenceIsBound(output: BatchDetectorOutput, claimed: ClaimedBatch): boolean {
    return this.#evidenceViolation(output, claimed) === undefined
  }

  /**
   * Names the first reason the answer's evidence cannot be bound, or undefined
   * when it binds. Kept separate from the boolean gate so a rejection can say
   * *which* digest was refused instead of only that something was - the stored
   * batch has room for a code, not for an explanation.
   */
  #evidenceViolation(output: BatchDetectorOutput, claimed: ClaimedBatch): string | undefined {
    const unique = this.#uniqueEvidenceDigests(claimed.batch.sessionLifecycleKey)
    const supplied = claimed.input.observations.filter(item => item.directUserEvidence.length > 0 && unique.has(item.evidenceDigest))
      .map(item => item.evidenceDigest)
    const current = new Set(claimed.batch.observationManifest.filter(item => supplied.includes(item.evidenceDigest)).map(item => item.evidenceDigest))
    const allowed = new Set(output.result === 'READY' ? supplied : [...supplied, ...claimed.input.carry.flatMap(item => item.evidenceDigests)])
    const groups = output.result === 'READY' ? output.intents : output.result === 'DEFER' ? output.carry : []
    for (const group of groups) {
      const foreign = group.evidenceDigests.filter(digest => !allowed.has(digest))
      if (foreign.length > 0) {
        return `cited ${foreign.length}/${group.evidenceDigests.length} digest(s) outside allowed: ${foreign.map(digest => digest.slice(0, 12)).join(',')}`
      }
      if (output.result === 'READY' && !group.evidenceDigests.some(digest => current.has(digest))) {
        return 'READY cited only carry-processed evidence, none from this window'
      }
    }
    return undefined
  }

  #uniqueEvidenceDigests(sessionLifecycleKey: string): Set<string> {
    const counts = new Map<string, number>()
    for (const [, item] of this.#observations.entries()) {
      if (item.sessionLifecycleKey !== sessionLifecycleKey) continue
      counts.set(item.evidenceDigest, (counts.get(item.evidenceDigest) ?? 0) + 1)
    }
    // Legacy carry records contain digests rather than observation IDs. Empty
    // evidence and duplicated digests cannot identify a particular observation.
    return new Set([...counts].filter(([, count]) => count === 1).map(([digest]) => digest))
  }

  async #advanceCursor(batch: SessionBatchV2): Promise<void> {
    await this.#global.runExclusive(async global => {
      const advanced = this.#applyCursorAdvance(global, batch)
      return advanced === undefined ? { value: undefined } : { value: undefined, global: advanced }
    })
  }

  #applyCursorAdvance(global: GlobalV2, batch: SessionBatchV2): GlobalV2 | undefined {
    const cursor = global.sessions[batch.sessionLifecycleKey]
    if (cursor === undefined) throw new Error('Terminal batch has no Session cursor')
    const ownsActiveSlot = cursor.activeBatchId === batch.batchId
    // A retroactively reopened batch is claimed and committed after the
    // durable cursor already passed its range, so `detectedThroughTurnEndSeq`
    // equals (or exceeds) `lastTurnEndSeq`. It still has to release the active
    // slot it was handed when reopened; skipping here would leave the Session
    // pointing at a terminal batch and freeze every later Turn behind it.
    // Only a replayed terminal batch that no longer owns the slot is a no-op.
    if (!ownsActiveSlot && batch.lastTurnEndSeq <= cursor.detectedThroughTurnEndSeq) {
      return undefined
    }
    if (cursor.activeBatchId !== undefined && !ownsActiveSlot) {
      throw new Error('Terminal batch conflicts with another active batch')
    }
    const { activeBatchId: _activeBatchId, ...rest } = cursor
    const advances = batch.lastTurnEndSeq >= cursor.detectedThroughTurnEndSeq
    const nextCarry = !advances
      ? cursor.openExperienceCarry
      : batch.detector.result === 'DEFER'
        ? batch.detector.carry
        : ['NONE', 'READY'].includes(batch.detector.result)
          ? []
          : cursor.openExperienceCarry
    return {
      ...global,
      sessions: {
        ...global.sessions,
        [batch.sessionLifecycleKey]: {
          ...rest,
          detectedThroughTurnEndSeq: Math.max(cursor.detectedThroughTurnEndSeq, batch.lastTurnEndSeq),
          openExperienceCarry: nextCarry,
          updatedAt: this.#isoNow(),
        },
      },
    }
  }

  #assertClaim(batch: SessionBatchV2, claimed: ClaimedBatch): void {
    if (
      batch.state !== 'DETECTION_CLAIMED'
      || batch.detector.calls[0]?.callId !== claimed.callId
      || batch.detector.calls[0]?.inputDigest !== claimed.inputDigest
    ) throw new Error('Detector claim changed before commit')
  }

  async #repairReadyIntents(batch: SessionBatchV2): Promise<void> {
    for (const intentId of batch.detector.intentIds) {
      await this.#intents.update(intentId, current => {
        if (current.batchId !== batch.batchId) throw new Error('Ready Intent belongs to another batch')
        if (current.status !== 'DETECTOR_STAGED') return current
        return ExperienceIntentV2Schema.parse({
          ...current,
          revision: current.revision + 1,
          status: 'WAITING_FOR_QUIESCENCE',
          updatedAt: this.#isoNow(),
        })
      })
    }
  }

  async #repairCommittedReady(): Promise<void> {
    const batches = [...this.#batches.entries()]
      .map(([, value]) => SessionBatchV2Schema.parse(value))
      .filter(batch => batch.state === 'COMMITTED_READY')
      .sort((left, right) => left.lastTurnEndSeq - right.lastTurnEndSeq)
    for (const batch of batches) await this.#repairReadyIntents(batch)
  }

  async #discardStagedIntents(batchId: string): Promise<void> {
    for (const [intentId, intent] of this.#intents.entries()) {
      if (intent.batchId === batchId && intent.status === 'DETECTOR_STAGED') await this.#intents.delete(intentId)
    }
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString()
  }

  #outputDigest(raw: unknown): string {
    try {
      const serialized = canonicalJson(raw)
      return sha256Utf8(typeof serialized === 'string' ? serialized : 'null')
    } catch {
      return sha256Utf8('[UNSERIALIZABLE_DETECTOR_OUTPUT]')
    }
  }

  /**
   * Hands the rejected answer to the diagnostic sink. Never throws and never
   * blocks the batch: a batch that failed must still fail the same way whether
   * or not anyone is listening, so an observer error is swallowed here.
   */
  /**
   * Names why a detector result could not be written back.
   *
   * Observation only: a reporter that throws must not change which branch is
   * taken, because the batch has already been claimed and the answer is gone.
   */
  #reportCommitFailure(claimed: ClaimedBatch, attempt: DetectorCommitFailure['attempt'], error: unknown): void {
    const observer = this.#onCommitFailed
    if (observer === undefined) return
    try {
      observer({
        batchId: claimed.batch.batchId,
        sessionLifecycleKey: claimed.batch.sessionLifecycleKey,
        attempt,
        detail: error instanceof Error ? error.message : String(error),
      })
    } catch {}
  }

  #reportInvalidOutput(
    claimed: ClaimedBatch,
    parsed: ReturnType<typeof detectorOutputSchema.safeParse>,
    raw: unknown,
  ): void {
    const observer = this.#onInvalidOutput
    if (observer === undefined) return
    try {
      let branch: InvalidDetectorOutputDiagnosis['branch'] = 'EVIDENCE'
      let detail = 'answer did not match either known shape'
      if (!parsed.success) {
        branch = 'SHAPE'
        const issue = parsed.error.issues[0]
        detail = issue === undefined
          ? 'schema rejected the answer with no issue recorded'
          : `${issue.path.join('.') || '<root>'}: ${issue.message}`
      } else {
        detail = this.#evidenceViolation(parsed.data, claimed) ?? 'evidence binding rejected the answer'
      }
      observer({
        batchId: claimed.batch.batchId,
        sessionLifecycleKey: claimed.batch.sessionLifecycleKey,
        callId: claimed.callId,
        branch,
        detail,
        excerpt: this.#outputExcerpt(raw),
      })
    } catch {
      // Observation must never change whether the batch is rejected.
    }
  }

  /**
   * A short single-line view of what the model said. Bounded because a wrong
   * answer can be arbitrarily large, and flattened because a log line that
   * contains newlines cannot be grepped reliably.
   */
  #outputExcerpt(raw: unknown): string {
    let text: string
    try {
      const serialized = canonicalJson(raw)
      text = typeof serialized === 'string' ? serialized : String(raw)
    } catch {
      return String(raw).slice(0, 200)
    }
    return text.replace(/\s+/gu, ' ').slice(0, 400)
  }
}
