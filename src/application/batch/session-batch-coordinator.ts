import { Run2skillV2GlobalStore } from '../../adapters/dsh-storage/v2-global-store.js'
import type { Run2skillV2Domain } from '../../adapters/dsh-storage/v2-types.js'
import { canonicalJson } from '../../domain/learn/identity.js'
import { sha256Utf8 } from '../../domain/observe/hashing.js'
import {
  SessionBatchV2Schema,
  TurnObservationV2Schema,
  deriveSessionBatchIdV2,
  type GlobalV2,
  type SessionBatchV2,
  type TurnObservationV2,
  RUN2SKILL_V2_LIMITS,
} from '../../domain/v2/index.js'

export const SESSION_BATCH_COMPLETE_TURN_THRESHOLD = 5
export const SESSION_BATCH_IDLE_MS = RUN2SKILL_V2_LIMITS.sessionIdleMs
export const SESSION_BATCH_DETECTOR_POLICY_VERSION = 'batch-detector-v1'
export const SESSION_BATCH_ROUTE_UNAVAILABLE_POLICY_VERSION = 'route-unavailable-v1'

const TERMINAL_BATCH_STATES = new Set<SessionBatchV2['state']>([
  'COMMITTED_NONE', 'COMMITTED_DEFER', 'COMMITTED_READY', 'NEEDS_ATTENTION',
])
const TRIGGER_ORDER = ['EXPLICIT', 'THRESHOLD', 'IDLE'] as const

export class SessionBatchIdentityConflictError extends Error {
  constructor(message = 'Durable v2 identity already contains different facts') {
    super(message)
    this.name = 'SessionBatchIdentityConflictError'
  }
}

export class SessionBatchStateConflictError extends Error {
  constructor(message = 'Durable v2 batch state is contradictory') {
    super(message)
    this.name = 'SessionBatchStateConflictError'
  }
}

export interface SessionBatchCoordinatorOptions {
  readonly captureBaseline: (
    sessionLifecycleKey: string,
  ) => Promise<SessionBatchV2['batchManifestBaseline']>
  readonly captureRouteSnapshot: (
    sessionLifecycleKey: string,
    observations: readonly TurnObservationV2[],
  ) => Promise<SessionBatchV2['routeSnapshot']>
  readonly now?: () => number
  readonly detectorPolicyVersion?: string
}

export interface ObservationBatchResult {
  readonly observationChanged: boolean
  readonly batchChanged: boolean
  readonly batch?: SessionBatchV2
}

export interface RetroactiveReopenResult {
  readonly batchId: string
  readonly reopened: boolean
  readonly reason?: 'MISSING' | 'NOT_ELIGIBLE' | 'ROUTE_UNAVAILABLE' | 'SESSION_BUSY'
  readonly batch?: SessionBatchV2
}

interface FreezeCandidate {
  readonly observations: readonly TurnObservationV2[]
  readonly reasons: readonly SessionBatchV2['triggerReasons'][number][]
}

type SessionCursorV2 = NonNullable<GlobalV2['sessions'][string]>
type CursorBatchManifestBaseline = NonNullable<SessionCursorV2['batchManifestBaseline']>

function withoutUndefinedActiveBatch(
  cursor: SessionCursorV2,
): SessionCursorV2 {
  const { activeBatchId: _activeBatchId, ...rest } = cursor
  return rest
}

function withoutBatchManifestBaseline(cursor: SessionCursorV2): SessionCursorV2 {
  const { batchManifestBaseline: _batchManifestBaseline, ...rest } = cursor
  return rest
}

function consumeManualSynthesisRequest(
  cursor: SessionCursorV2,
  throughTurnEndSeq: number,
): SessionCursorV2 {
  if (
    cursor.manualSynthesisRequest === undefined
    || cursor.manualSynthesisRequest.throughTurnEndSeq > throughTurnEndSeq
  ) return cursor
  const { manualSynthesisRequest: _request, ...rest } = cursor
  return rest
}

function canonicalReasons(reasons: Iterable<SessionBatchV2['triggerReasons'][number]>): SessionBatchV2['triggerReasons'] {
  const unique = new Set(reasons)
  return TRIGGER_ORDER.filter(reason => unique.has(reason))
}

function latestIso(left: string | undefined, right: string): string {
  if (left === undefined) return right
  return Date.parse(left) >= Date.parse(right) ? left : right
}

function sessionRecoveryMetadata(
  cursor: Pick<SessionCursorV2, 'headerRevision' | 'observedLogPrefixDigest'> | undefined,
  receipt: TurnObservationV2['sessionRecovery'],
): Pick<SessionCursorV2, 'headerRevision' | 'observedLogPrefixDigest'> {
  const headerRevision = receipt?.headerRevision ?? cursor?.headerRevision
  const observedLogPrefixDigest = receipt?.observedLogPrefixDigest ?? cursor?.observedLogPrefixDigest
  if (headerRevision === undefined || observedLogPrefixDigest === undefined) return {}
  return { headerRevision, observedLogPrefixDigest }
}

export class SessionBatchCoordinator {
  readonly #global: Run2skillV2GlobalStore
  readonly #observations
  readonly #batches
  readonly #captureBaseline
  readonly #captureRouteSnapshot
  readonly #now
  readonly #detectorPolicyVersion
  #recovered = false
  #recovery: Promise<void> | undefined

  constructor(domain: Run2skillV2Domain, options: SessionBatchCoordinatorOptions) {
    this.#global = Run2skillV2GlobalStore.for(domain)
    this.#observations = domain.table('turn_observations')
    this.#batches = domain.table('session_batches')
    this.#captureBaseline = options.captureBaseline
    this.#captureRouteSnapshot = options.captureRouteSnapshot
    this.#now = options.now ?? Date.now
    this.#detectorPolicyVersion = options.detectorPolicyVersion ?? SESSION_BATCH_DETECTOR_POLICY_VERSION
  }

  prepareSessionWindow(sessionLifecycleKey: string): Promise<boolean> {
    return this.#global.runExclusive(async current => {
      const cursor = current.sessions[sessionLifecycleKey]
      const afterTurnEndSeq = this.#windowStart(cursor)
      const atPreTurnBoundary = (cursor?.observedThroughTurnEndSeq ?? 0) === afterTurnEndSeq
      const existing = cursor?.batchManifestBaseline
      // Reuse a baseline only when it is complete, or when a retry could not
      // improve it anyway. An incomplete baseline is a failed capture, not an
      // observed fact: reusing it turns one transient failure into a permanent
      // one, because the window start does not move again until a new batch is
      // frozen — and that batch inherits this same failed baseline. A retry is
      // only meaningful at the pre-turn boundary; past it the manifest already
      // covers later Turns and could not honestly describe the "before" state.
      if (
        existing?.afterTurnEndSeq === afterTurnEndSeq
        && (existing.complete || !atPreTurnBoundary)
      ) return { value: false }
      // The gate runs just before a Turn starts, but by then the previous Turn's
      // observation is usually already durable, so `observedThroughTurnEndSeq`
      // sits ahead of the window start whenever detection has not frozen that
      // Turn into a batch yet. Capturing here would describe a moment *after* the
      // Turn the batch will start with, and `#safeBaseline` would dutifully mark
      // it incomplete. That record then sticks: every freeze in the window reuses
      // the same "incomplete" verdict and the batch is born without a baseline.
      // Refusing to capture is the honest answer — the gate retries on later
      // steps, and detection catches up during the Turn because a running Turn
      // adds no further observations.
      if (!atPreTurnBoundary) return { value: false }
      const baseline = await this.#safeBaseline(
        sessionLifecycleKey,
        afterTurnEndSeq,
        atPreTurnBoundary,
      )
      const nextCursor: SessionCursorV2 = {
        observedThroughTurnEndSeq: cursor?.observedThroughTurnEndSeq ?? 0,
        detectedThroughTurnEndSeq: cursor?.detectedThroughTurnEndSeq ?? 0,
        ...(cursor?.headerRevision === undefined ? {} : { headerRevision: cursor.headerRevision }),
        ...(cursor?.observedLogPrefixDigest === undefined
          ? {}
          : { observedLogPrefixDigest: cursor.observedLogPrefixDigest }),
        ...(cursor?.activeBatchId === undefined ? {} : { activeBatchId: cursor.activeBatchId }),
        ...(cursor?.manualSynthesisRequest === undefined
          ? {}
          : { manualSynthesisRequest: cursor.manualSynthesisRequest }),
        ...(cursor?.lastActivityAt === undefined ? {} : { lastActivityAt: cursor.lastActivityAt }),
        batchManifestBaseline: baseline,
        openExperienceCarry: cursor?.openExperienceCarry ?? [],
        updatedAt: this.#isoNow(),
      }
      return {
        value: true,
        global: { ...current, sessions: { ...current.sessions, [sessionLifecycleKey]: nextCursor } },
      }
    })
  }

  recordObservation(value: TurnObservationV2): Promise<ObservationBatchResult> {
    return this.#global.runExclusive(async current => {
      const stored = this.#observations.get(value.observationId)
      if (stored !== undefined && canonicalJson(stored) !== canonicalJson(value)) {
        throw new SessionBatchIdentityConflictError('Observation identity conflict')
      }
      const observation = TurnObservationV2Schema.parse(value)
      if (observation.revision !== 1) throw new SessionBatchStateConflictError('New TurnObservation must start at revision 1')
      const cursor = current.sessions[observation.sessionLifecycleKey]
      if (
        stored === undefined
        && cursor !== undefined
        && observation.turnEndSeq <= cursor.observedThroughTurnEndSeq
      ) throw new SessionBatchStateConflictError('Observation arrived behind the durable session cursor')

      const observationChanged = stored === undefined
      if (observationChanged) await this.#observations.put(observation.observationId, observation)
      const windowStart = this.#windowStart(cursor)
      const bound = cursor?.batchManifestBaseline
      // An incomplete baseline is a failed or stale capture, not an observed
      // fact: reusing it copies one capture failure into this batch and into
      // every batch derived from it. Treat it as absent and try again, but only
      // at the pre-turn boundary — past it the manifest already covers later
      // Turns and could not honestly describe the "before" state.
      const boundBaseline = bound?.afterTurnEndSeq === windowStart && bound.complete ? bound : undefined
      // This capture happens *after* the Turn ended, so the manifest already
      // reflects that Turn's writes. It is a "current" snapshot, never the
      // "before" state a batch needs, and the boundary flag stays false on
      // purpose: a batch whose baseline came from here would silently describe
      // the wrong moment. The pre-Turn capture has exactly one legitimate
      // source — the host's pre-step gate, which runs before the Turn starts.
      const baseline = boundBaseline ?? (
        stored === undefined
          ? await this.#safeBaseline(observation.sessionLifecycleKey, windowStart, false)
          : undefined
      )
      const observedThroughTurnEndSeq = Math.max(
        cursor?.observedThroughTurnEndSeq ?? 0,
        observation.turnEndSeq,
      )
      const nextCursor: SessionCursorV2 = {
        observedThroughTurnEndSeq,
        detectedThroughTurnEndSeq: cursor?.detectedThroughTurnEndSeq ?? 0,
        ...sessionRecoveryMetadata(cursor, observation.sessionRecovery),
        ...(cursor?.activeBatchId === undefined ? {} : { activeBatchId: cursor.activeBatchId }),
        ...(cursor?.manualSynthesisRequest === undefined
          ? {}
          : {
              manualSynthesisRequest: {
                ...cursor.manualSynthesisRequest,
                throughTurnEndSeq: observedThroughTurnEndSeq,
              },
            }),
        lastActivityAt: latestIso(cursor?.lastActivityAt, observation.observedAt),
        ...(baseline === undefined ? {} : { batchManifestBaseline: baseline }),
        openExperienceCarry: cursor?.openExperienceCarry ?? [],
        updatedAt: this.#isoNow(),
      }
      const withObservation: GlobalV2 = {
        ...current,
        sessions: { ...current.sessions, [observation.sessionLifecycleKey]: nextCursor },
      }
      const frozen = await this.#freezeOne(withObservation, observation.sessionLifecycleKey, undefined)
      return {
        value: {
          observationChanged,
          batchChanged: frozen.changed,
          ...(frozen.batch === undefined ? {} : { batch: frozen.batch }),
        },
        global: frozen.global,
      }
    })
  }

  flushIdle(now = this.#now()): Promise<readonly SessionBatchV2[]> {
    return this.#global.runExclusive(async current => {
      let next = current
      const frozen: SessionBatchV2[] = []
      for (const lifecycleKey of Object.keys(current.sessions).sort()) {
        const result = await this.#freezeOne(next, lifecycleKey, now)
        next = result.global
        if (result.changed && result.batch !== undefined) frozen.push(result.batch)
      }
      return { value: frozen, global: next }
    })
  }

  requestSynthesis(sessionLifecycleKey: string): Promise<{
    readonly changed: boolean
    readonly disposition: 'EMPTY' | 'PROCESSING' | 'QUEUED'
  }> {
    return this.#global.runExclusive<{
      readonly changed: boolean
      readonly disposition: 'EMPTY' | 'PROCESSING' | 'QUEUED'
    }>(async current => {
      const cursor = current.sessions[sessionLifecycleKey]
      if (cursor === undefined) return { value: { changed: false, disposition: 'EMPTY' } }
      const active = cursor.activeBatchId === undefined
        ? undefined
        : SessionBatchV2Schema.safeParse(this.#batches.get(cursor.activeBatchId)).data
      const pendingAfter = active?.lastTurnEndSeq ?? cursor.detectedThroughTurnEndSeq
      if (cursor.observedThroughTurnEndSeq <= pendingAfter) {
        return { value: { changed: false, disposition: active === undefined ? 'EMPTY' : 'PROCESSING' } }
      }
      if (cursor.manualSynthesisRequest?.throughTurnEndSeq === cursor.observedThroughTurnEndSeq) {
        return { value: { changed: false, disposition: 'QUEUED' } }
      }
      const nextCursor: SessionCursorV2 = {
        ...cursor,
        manualSynthesisRequest: {
          throughTurnEndSeq: cursor.observedThroughTurnEndSeq,
          requestedAt: this.#isoNow(),
        },
        updatedAt: this.#isoNow(),
      }
      return {
        value: { changed: true, disposition: 'QUEUED' },
        global: { ...current, sessions: { ...current.sessions, [sessionLifecycleKey]: nextCursor } },
      }
    })
  }

  flushRequested(
    permit: (sessionLifecycleKey: string) => boolean | Promise<boolean> = () => true,
  ): Promise<readonly SessionBatchV2[]> {
    return this.#global.runExclusive(async current => {
      let next = current
      const frozen: SessionBatchV2[] = []
      for (const lifecycleKey of Object.keys(current.sessions).sort()) {
        if (next.sessions[lifecycleKey]?.manualSynthesisRequest === undefined) continue
        if (!await permit(lifecycleKey)) continue
        const result = await this.#freezeOne(next, lifecycleKey, undefined, true)
        next = result.global
        if (result.changed && result.batch !== undefined) frozen.push(result.batch)
      }
      return { value: frozen, global: next }
    })
  }

  /**
   * Reopens a terminal NEEDS_ATTENTION batch for one more detection attempt
   * (the silent-consolidation channel). Only the detector is retried: the
   * frozen observation manifest and range stay untouched, so the batch keeps
   * its identity. What changes:
   *  - the baseline is re-captured now that every Session is idle, marked with
   *    `retroactive` so the old (possibly incomplete) capture is not erased;
   *  - `createdAt` moves to the refresh instant (the batch id does not cover
   *    timestamps), keeping `observedAt <= createdAt` true;
   *  - the durable cursor keeps `detectedThroughTurnEndSeq` untouched — it
   *    never moves backwards — and only hands the old carry and the active
   *    slot to the reopened batch.
   */
  reopenForRetroactiveConsolidation(batchId: string): Promise<RetroactiveReopenResult> {
    return this.#global.runExclusive<RetroactiveReopenResult>(async current => {
      const raw = this.#batches.get(batchId)
      if (raw === undefined) return { value: { batchId, reopened: false, reason: 'MISSING' } }
      const parsed = SessionBatchV2Schema.safeParse(raw)
      if (!parsed.success) return { value: { batchId, reopened: false, reason: 'NOT_ELIGIBLE' } }
      const batch = parsed.data
      const lifecycleKey = batch.sessionLifecycleKey
      const cursor = current.sessions[lifecycleKey]
      // Already reopened by an earlier call and still waiting for the worker:
      // idempotent success, no second baseline refresh.
      if (batch.state === 'FROZEN' && cursor?.activeBatchId === batch.batchId) {
        return { value: { batchId, reopened: true, batch } }
      }
      if (batch.state !== 'NEEDS_ATTENTION') {
        return { value: { batchId, reopened: false, reason: 'NOT_ELIGIBLE' } }
      }
      if (
        batch.routeSnapshot.failureCode === 'ROUTE_UNAVAILABLE'
        || batch.detector.failureCode === 'ROUTE_UNAVAILABLE'
      ) return { value: { batchId, reopened: false, reason: 'ROUTE_UNAVAILABLE' } }
      if (cursor === undefined) return { value: { batchId, reopened: false, reason: 'NOT_ELIGIBLE' } }
      if (cursor.activeBatchId !== undefined) {
        return { value: { batchId, reopened: false, reason: 'SESSION_BUSY' } }
      }
      const prior = batch.batchManifestBaseline
      const fresh = await this.#safeBaseline(lifecycleKey, batch.lastTurnEndSeq, true)
      // Re-resolve the route: a retry is happening because the old attempt
      // failed, and the frozen snapshot may name a provider this installation
      // no longer registers. Keep the old snapshot if no usable route resolves;
      // the detector claim path then parks the batch as ROUTE_UNAVAILABLE.
      let routeSnapshot = batch.routeSnapshot
      try {
        const observations = batch.observationManifest
          .map(entry => {
            const stored = this.#observations.get(entry.observationId)
            return stored === undefined ? undefined : TurnObservationV2Schema.parse(stored)
          })
          .filter((item): item is TurnObservationV2 => item !== undefined)
        if (observations.length > 0) {
          routeSnapshot = await this.#captureRouteSnapshot(lifecycleKey, observations)
        }
      } catch {}
      const now = this.#isoNow()
      const priorFailures = [...(prior.retroactive?.priorFailures ?? [])]
      const latestCall = batch.detector.calls[0]
      if (latestCall !== undefined || batch.detector.failureCode !== undefined) {
        priorFailures.push({
          ...(latestCall === undefined ? {} : { callId: latestCall.callId, outcome: latestCall.outcome }),
          ...(batch.detector.failureCode === undefined
            ? {}
            : { failureCode: batch.detector.failureCode }),
          recordedAt: batch.updatedAt,
        })
      }
      const refreshedBaseline: SessionBatchV2['batchManifestBaseline'] = {
        observedAt: fresh.observedAt,
        rootManifestDigest: fresh.rootManifestDigest,
        runtimeCatalogDigest: fresh.runtimeCatalogDigest,
        complete: fresh.complete,
        ...(fresh.ownershipCandidates === undefined
          ? {}
          : { ownershipCandidates: fresh.ownershipCandidates }),
        retroactive: {
          reason: 'SILENT_CONSOLIDATION',
          originalObservedAt: prior.retroactive?.originalObservedAt ?? prior.observedAt,
          originalComplete: prior.retroactive?.originalComplete ?? prior.complete,
          refreshedAt: now,
          ...(priorFailures.length === 0 ? {} : { priorFailures: priorFailures.slice(-8) }),
        },
      }
      const reopened = SessionBatchV2Schema.parse({
        ...batch,
        revision: batch.revision + 1,
        batchManifestBaseline: refreshedBaseline,
        routeSnapshot,
        // FROZEN requires no call and no carry; the previous attention carry
        // moves to the Session cursor so the retry still receives it.
        detector: { result: 'NOT_RUN', calls: [], intentIds: [], carry: [] },
        state: 'FROZEN',
        createdAt: now,
        updatedAt: now,
      })
      await this.#batches.put(batchId, reopened)
      const nextCursor: SessionCursorV2 = {
        ...consumeManualSynthesisRequest(
          withoutBatchManifestBaseline(withoutUndefinedActiveBatch(cursor)),
          batch.lastTurnEndSeq,
        ),
        activeBatchId: batchId,
        openExperienceCarry: batch.detector.carry,
        updatedAt: now,
      }
      return {
        value: { batchId, reopened: true, batch: reopened },
        global: {
          ...current,
          sessions: { ...current.sessions, [lifecycleKey]: nextCursor },
        },
      }
    })
  }

  recover(now = this.#now()): Promise<void> {
    if (this.#recovered) return Promise.resolve()
    if (this.#recovery !== undefined) return this.#recovery
    const attempt = (async () => {
      // One short atomic rebuild, then one freeze decision per Session. Holding
      // the global lock across the whole pass froze every other RPC behind all
      // Sessions at once; a per-Session decision still serializes each freeze
      // but lets unrelated work interleave between Sessions.
      await this.#global.runExclusive(async current => ({
        value: undefined,
        global: this.#rebuildCursors(current),
      }))
      const keys = Object.keys(this.#global.get().sessions).sort()
      for (const lifecycleKey of keys) {
        await this.#global.runExclusive(async current => {
          const result = await this.#freezeOne(current, lifecycleKey, now)
          return result.changed ? { value: undefined, global: result.global } : { value: undefined }
        })
      }
      this.#recovered = true
    })()
    this.#recovery = attempt
    return attempt.finally(() => {
      if (this.#recovery === attempt) this.#recovery = undefined
    })
  }

  nextIdleAt(): number | undefined {
    const current = this.#global.get()
    let next: number | undefined
    for (const cursor of Object.values(current.sessions)) {
      if (
        cursor.activeBatchId !== undefined
        || cursor.manualSynthesisRequest !== undefined
        || cursor.observedThroughTurnEndSeq <= cursor.detectedThroughTurnEndSeq
        || cursor.lastActivityAt === undefined
      ) continue
      const deadline = Date.parse(cursor.lastActivityAt) + SESSION_BATCH_IDLE_MS
      if (!Number.isFinite(deadline)) continue
      next = next === undefined ? deadline : Math.min(next, deadline)
    }
    return next
  }

  #rebuildCursors(current: GlobalV2): GlobalV2 {
    const sessions = { ...current.sessions }
    const grouped = new Map<string, TurnObservationV2[]>()
    const detectedBySession = new Map<string, number>()
    const carryBySession = new Map<string, { readonly through: number; readonly carry: SessionBatchV2['detector']['carry'] }>()
    for (const [, raw] of this.#observations.entries()) {
      const item = TurnObservationV2Schema.parse(raw)
      const values = grouped.get(item.sessionLifecycleKey) ?? []
      values.push(item)
      grouped.set(item.sessionLifecycleKey, values)
    }
    const activeBySession = new Map<string, SessionBatchV2[]>()
    for (const [, raw] of this.#batches.entries()) {
      const batch = SessionBatchV2Schema.parse(raw)
      if (TERMINAL_BATCH_STATES.has(batch.state)) {
        detectedBySession.set(
          batch.sessionLifecycleKey,
          Math.max(detectedBySession.get(batch.sessionLifecycleKey) ?? 0, batch.lastTurnEndSeq),
        )
        const previousCarry = carryBySession.get(batch.sessionLifecycleKey)
        if (previousCarry === undefined || batch.lastTurnEndSeq > previousCarry.through) {
          carryBySession.set(batch.sessionLifecycleKey, {
            through: batch.lastTurnEndSeq,
            carry: ['DEFER', 'NEEDS_ATTENTION'].includes(batch.detector.result) ? batch.detector.carry : [],
          })
        }
        continue
      }
      const active = activeBySession.get(batch.sessionLifecycleKey) ?? []
      active.push(batch)
      activeBySession.set(batch.sessionLifecycleKey, active)
    }
    for (const [lifecycleKey, values] of grouped.entries()) {
      values.sort((left, right) => left.turnEndSeq - right.turnEndSeq)
      const tail = values.at(-1)!
      const existing = sessions[lifecycleKey]
      const observedThroughTurnEndSeq = Math.max(
        existing?.observedThroughTurnEndSeq ?? 0,
        tail.turnEndSeq,
      )
      sessions[lifecycleKey] = {
        observedThroughTurnEndSeq,
        detectedThroughTurnEndSeq: Math.max(
          existing?.detectedThroughTurnEndSeq ?? 0,
          detectedBySession.get(lifecycleKey) ?? 0,
        ),
        ...sessionRecoveryMetadata(existing, tail.sessionRecovery),
        ...(existing?.activeBatchId === undefined ? {} : { activeBatchId: existing.activeBatchId }),
        ...(existing?.manualSynthesisRequest === undefined
          ? {}
          : {
              manualSynthesisRequest: {
                ...existing.manualSynthesisRequest,
                throughTurnEndSeq: observedThroughTurnEndSeq,
              },
            }),
        lastActivityAt: latestIso(existing?.lastActivityAt, tail.observedAt),
        ...(existing?.batchManifestBaseline === undefined
          ? {}
          : { batchManifestBaseline: existing.batchManifestBaseline }),
        openExperienceCarry: carryBySession.get(lifecycleKey)?.carry ?? existing?.openExperienceCarry ?? [],
        updatedAt: this.#isoNow(),
      }
    }
    for (const [lifecycleKey, detectedThrough] of detectedBySession.entries()) {
      const cursor = sessions[lifecycleKey]
      if (cursor === undefined) continue
      const detectedThroughTurnEndSeq = Math.max(cursor.detectedThroughTurnEndSeq, detectedThrough)
      sessions[lifecycleKey] = {
        ...consumeManualSynthesisRequest(withoutUndefinedActiveBatch(cursor), detectedThroughTurnEndSeq),
        detectedThroughTurnEndSeq,
        openExperienceCarry: carryBySession.get(lifecycleKey)?.carry ?? cursor.openExperienceCarry,
        updatedAt: this.#isoNow(),
      }
    }
    for (const [lifecycleKey, active] of activeBySession.entries()) {
      if (active.length !== 1) throw new SessionBatchStateConflictError('Multiple active batches for one Session lifecycle')
      const cursor = sessions[lifecycleKey]
      if (cursor === undefined) throw new SessionBatchStateConflictError('Active batch has no durable Session cursor')
      const batch = active[0]!
      // The durable carry belongs to the cursor, not to the last terminal
      // batch: a retroactively reopened batch's carry was moved onto the cursor
      // by the reopen commit, and the terminal-batch scan above cannot see it.
      const durableCarry = current.sessions[lifecycleKey]?.openExperienceCarry
      sessions[lifecycleKey] = {
        ...consumeManualSynthesisRequest(cursor, batch.lastTurnEndSeq),
        ...(durableCarry === undefined ? {} : { openExperienceCarry: durableCarry }),
        activeBatchId: batch.batchId,
        updatedAt: this.#isoNow(),
      }
    }
    for (const [lifecycleKey, cursor] of Object.entries(sessions)) {
      const windowStart = this.#windowStart(cursor)
      const baseline = cursor.batchManifestBaseline
      if (baseline?.afterTurnEndSeq === windowStart) continue
      if (cursor.observedThroughTurnEndSeq > windowStart) {
        sessions[lifecycleKey] = {
          ...cursor,
          batchManifestBaseline: this.#unavailableBaseline(windowStart),
          updatedAt: this.#isoNow(),
        }
      } else if (baseline !== undefined) {
        sessions[lifecycleKey] = withoutBatchManifestBaseline(cursor)
      }
    }
    return { ...current, sessions }
  }

  async #freezeOne(
    current: GlobalV2,
    lifecycleKey: string,
    idleNow: number | undefined,
    allowManualRequest = false,
  ): Promise<{ readonly global: GlobalV2; readonly batch?: SessionBatchV2; readonly changed: boolean }> {
    const cursor = current.sessions[lifecycleKey]
    if (cursor === undefined) return { global: current, changed: false }
    if (cursor.activeBatchId !== undefined) {
      const active = this.#batches.get(cursor.activeBatchId)
      if (active === undefined || TERMINAL_BATCH_STATES.has(active.state)) {
        throw new SessionBatchStateConflictError('Session cursor references a missing or terminal active batch')
      }
      return { global: current, batch: active, changed: false }
    }
    if (!allowManualRequest && cursor.manualSynthesisRequest !== undefined) {
      return { global: current, changed: false }
    }
    const pending = [...this.#observations.entries()]
      .map(([, value]) => TurnObservationV2Schema.parse(value))
      .filter(item => item.sessionLifecycleKey === lifecycleKey && item.turnEndSeq > cursor.detectedThroughTurnEndSeq)
      .sort((left, right) => left.turnEndSeq - right.turnEndSeq)
    const candidate = this.#candidate(pending, cursor, idleNow, allowManualRequest)
    if (candidate === undefined) return { global: current, changed: false }
    const first = candidate.observations[0]!
    const last = candidate.observations.at(-1)!
    const windowStart = cursor.detectedThroughTurnEndSeq
    const bound = cursor.batchManifestBaseline
    // Only a complete baseline describes the window honestly. Reusing an
    // incomplete one would copy an earlier capture failure into this batch and
    // every batch after it; asking for a fresh capture instead at least gives
    // the boundary case a chance to succeed.
    const boundBaseline = bound?.afterTurnEndSeq === windowStart && bound.complete
      ? bound
      : await this.#safeBaseline(
          lifecycleKey,
          windowStart,
          (cursor.observedThroughTurnEndSeq ?? 0) === windowStart,
        )
    const { afterTurnEndSeq: _afterTurnEndSeq, ...baseline } = boundBaseline
    const facts = {
      sessionLifecycleKey: lifecycleKey,
      firstTurnEndSeq: first.turnEndSeq,
      lastTurnEndSeq: last.turnEndSeq,
      detectorPolicyVersion: this.#detectorPolicyVersion,
    }
    const observationManifest = candidate.observations.map(item => ({
      observationId: item.observationId,
      turnStartSeq: item.turnStartSeq,
      turnEndSeq: item.turnEndSeq,
      evidenceDigest: item.evidenceDigest,
      completeness: item.completeness,
    }))
    const batchId = deriveSessionBatchIdV2(facts)
    const existing = this.#batches.get(batchId)
    if (existing !== undefined) {
      const expectedStableFacts = canonicalJson({
        ...facts,
        triggerReasons: canonicalReasons(candidate.reasons),
        observationManifest,
      })
      const existingStableFacts = canonicalJson({
        sessionLifecycleKey: existing.sessionLifecycleKey,
        firstTurnEndSeq: existing.firstTurnEndSeq,
        lastTurnEndSeq: existing.lastTurnEndSeq,
        detectorPolicyVersion: existing.detectorPolicyVersion,
        triggerReasons: existing.triggerReasons,
        observationManifest: existing.observationManifest,
      })
      if (expectedStableFacts !== existingStableFacts) {
        throw new SessionBatchIdentityConflictError('Batch identity conflict')
      }
      if (existing.state === 'NEEDS_ATTENTION' && existing.routeSnapshot.failureCode === 'ROUTE_UNAVAILABLE') {
        return {
          batch: existing,
          changed: false,
          global: this.#commitTerminalCursor(current, lifecycleKey, cursor, existing, this.#isoNow()),
        }
      }
      if (existing.state !== 'FROZEN') throw new SessionBatchIdentityConflictError('Batch identity conflict')
      return {
        batch: existing,
        changed: false,
        global: {
          ...current,
          sessions: {
            ...current.sessions,
            [lifecycleKey]: {
              ...consumeManualSynthesisRequest(withoutBatchManifestBaseline(cursor), existing.lastTurnEndSeq),
              activeBatchId: existing.batchId,
              updatedAt: this.#isoNow(),
            },
          },
        },
      }
    }
    const now = this.#isoNow()
    let routeSnapshot: SessionBatchV2['routeSnapshot']
    try {
      routeSnapshot = await this.#captureRouteSnapshot(lifecycleKey, candidate.observations)
    } catch {
      const carry = cursor.openExperienceCarry
      const batch = SessionBatchV2Schema.parse({
        schemaVersion: 1,
        revision: 1,
        batchId,
        ...facts,
        triggerReasons: canonicalReasons(candidate.reasons),
        observationManifest,
        observationManifestDigest: sha256Utf8(canonicalJson(observationManifest)),
        batchManifestBaseline: baseline,
        manifestEndObservation: { state: 'PENDING' },
        routeSnapshot: {
          provider: 'unavailable',
          model: 'unavailable',
          policyVersion: SESSION_BATCH_ROUTE_UNAVAILABLE_POLICY_VERSION,
          maxInputBytes: 1,
          maxOutputBytes: 1,
          failureCode: 'ROUTE_UNAVAILABLE',
        },
        detector: {
          result: 'NEEDS_ATTENTION',
          failureCode: 'ROUTE_UNAVAILABLE',
          calls: [],
          intentIds: [],
          carry,
          ...(carry.length === 0 ? {} : { carryDigest: sha256Utf8(canonicalJson(carry)) }),
        },
        state: 'NEEDS_ATTENTION',
        createdAt: now,
        updatedAt: now,
      })
      await this.#batches.put(batch.batchId, batch)
      return {
        batch,
        changed: true,
        global: this.#commitTerminalCursor(current, lifecycleKey, cursor, batch, now),
      }
    }
    const batch = SessionBatchV2Schema.parse({
      schemaVersion: 1,
      revision: 1,
      batchId,
      ...facts,
      triggerReasons: canonicalReasons(candidate.reasons),
      observationManifest,
      observationManifestDigest: sha256Utf8(canonicalJson(observationManifest)),
      batchManifestBaseline: baseline,
      manifestEndObservation: { state: 'PENDING' },
      routeSnapshot,
      detector: { result: 'NOT_RUN', calls: [], intentIds: [], carry: [] },
      state: 'FROZEN',
      createdAt: now,
      updatedAt: now,
    })
    await this.#batches.put(batch.batchId, batch)
    return {
      batch,
      changed: true,
      global: {
        ...current,
        sessions: {
          ...current.sessions,
          [lifecycleKey]: {
            ...consumeManualSynthesisRequest(withoutBatchManifestBaseline(cursor), batch.lastTurnEndSeq),
            activeBatchId: batch.batchId,
            updatedAt: now,
          },
        },
      },
    }
  }

  #commitTerminalCursor(
    current: GlobalV2,
    lifecycleKey: string,
    cursor: SessionCursorV2,
    batch: SessionBatchV2,
    now: string,
  ): GlobalV2 {
    const withoutBaseline = consumeManualSynthesisRequest(
      withoutBatchManifestBaseline(withoutUndefinedActiveBatch(cursor)),
      batch.lastTurnEndSeq,
    )
    return {
      ...current,
      sessions: {
        ...current.sessions,
        [lifecycleKey]: {
          ...withoutBaseline,
          detectedThroughTurnEndSeq: Math.max(cursor.detectedThroughTurnEndSeq, batch.lastTurnEndSeq),
          openExperienceCarry: batch.detector.carry,
          updatedAt: now,
        },
      },
    }
  }

  #candidate(
    pending: readonly TurnObservationV2[],
    cursor: SessionCursorV2,
    idleNow: number | undefined,
    allowManualRequest: boolean,
  ): FreezeCandidate | undefined {
    if (pending.length === 0) return undefined
    const explicitIndex = pending.findIndex(item => item.explicitSaveRequested)
    const manualIndex = !allowManualRequest || cursor.manualSynthesisRequest === undefined
      ? -1
      : pending.findIndex(item => item.turnEndSeq >= cursor.manualSynthesisRequest!.throughTurnEndSeq)
    let completeCount = 0
    let thresholdIndex = -1
    for (const [index, item] of pending.entries()) {
      if (item.completeness === 'COMPLETE') completeCount += 1
      if (completeCount === SESSION_BATCH_COMPLETE_TURN_THRESHOLD) {
        thresholdIndex = index
        break
      }
    }
    if (allowManualRequest && cursor.manualSynthesisRequest !== undefined) {
      if (manualIndex < 0) return undefined
      const reasons: SessionBatchV2['triggerReasons'][number][] = ['EXPLICIT']
      if (thresholdIndex >= 0 && thresholdIndex <= manualIndex) reasons.push('THRESHOLD')
      return { observations: pending.slice(0, manualIndex + 1), reasons }
    }
    const immediateIndexes = [explicitIndex, thresholdIndex].filter(index => index >= 0)
    if (immediateIndexes.length > 0) {
      const endIndex = Math.min(...immediateIndexes)
      const reasons: SessionBatchV2['triggerReasons'][number][] = []
      if (explicitIndex === endIndex) reasons.push('EXPLICIT')
      if (thresholdIndex === endIndex) reasons.push('THRESHOLD')
      return { observations: pending.slice(0, endIndex + 1), reasons }
    }
    if (idleNow === undefined || cursor.lastActivityAt === undefined) return undefined
    const deadline = Date.parse(cursor.lastActivityAt) + SESSION_BATCH_IDLE_MS
    if (!Number.isFinite(deadline) || idleNow < deadline) return undefined
    return { observations: pending, reasons: ['IDLE'] }
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString()
  }

  async #safeBaseline(
    sessionLifecycleKey: string,
    afterTurnEndSeq: number,
    atPreTurnBoundary: boolean,
  ): Promise<CursorBatchManifestBaseline> {
    try {
      const baseline = await this.#captureBaseline(sessionLifecycleKey)
      return {
        ...baseline,
        afterTurnEndSeq,
        complete: atPreTurnBoundary && baseline.complete,
      }
    } catch {
      return this.#unavailableBaseline(afterTurnEndSeq)
    }
  }

  #unavailableBaseline(afterTurnEndSeq: number): CursorBatchManifestBaseline {
    return {
      observedAt: this.#isoNow(),
      rootManifestDigest: sha256Utf8(''),
      runtimeCatalogDigest: sha256Utf8(''),
      complete: false,
      afterTurnEndSeq,
    }
  }

  #windowStart(cursor: SessionCursorV2 | undefined): number {
    const detected = cursor?.detectedThroughTurnEndSeq ?? 0
    if (cursor?.activeBatchId !== undefined) {
      const active = this.#batches.get(cursor.activeBatchId)
      if (active !== undefined && !TERMINAL_BATCH_STATES.has(active.state)) {
        // A retroactively reopened batch ends behind the durable cursor (the
        // cursor never moves backwards), so its lastTurnEndSeq must never pull
        // the window start below detectedThroughTurnEndSeq: a baseline bound
        // there fails the cursor's "afterTurnEndSeq inside [detected, observed]"
        // invariant and bricks recovery for that Session.
        return Math.max(active.lastTurnEndSeq, detected)
      }
    }
    return detected
  }
}
