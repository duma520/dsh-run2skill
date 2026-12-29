import type { WorkspaceBindingPort } from '../../application/capture/turn-capture-processor.js'
import type { GapScanResult } from '../../application/capture/bounded-gap-scanner.js'
import {
  GAP_SCAN_MAX_EVENTS,
  GAP_SCAN_MAX_SESSIONS,
  GAP_SCAN_TIME_SLICE_MS,
} from '../../application/capture/bounded-gap-scanner.js'
import type { RuntimeNotices } from '../../application/capture/runtime-notices.js'
import { canonicalJson } from '../../domain/learn/identity.js'
import { sha256Utf8 } from '../../domain/observe/hashing.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../../domain/observe/signal-key.js'
import {
  GlobalV2Schema,
  deriveLegacyPendingProposalCatalogV2,
} from '../../domain/v2/index.js'
import type { Run2skillV2Domain } from '../dsh-storage/v2-types.js'
import { Run2skillV2GlobalStore } from '../dsh-storage/v2-global-store.js'
import { classifySessionRoot } from './observation.js'
import type { DshSessionEvent, DshSessionHeader } from './types.js'
import type { DshSessionGapReader } from './gap-reader.js'
import {
  advanceDshRequestRouteV2,
  type DshRequestRouteSnapshot,
} from './v2-turn-observation.js'
import {
  DSH_SESSION_LOG_PREFIX_GENESIS,
  deriveDshSessionLogPrefixDigest,
  extendDshSessionLogPrefixDigest,
} from './v2-log-prefix.js'

const EMPTY_COUNTS = Object.freeze({ workItems: 0, lineages: 0, activeLegacyProposals: 0 })

interface RootSnapshot {
  readonly header: DshSessionHeader
  readonly revision: string
  readonly lifecycleKey: string
}

interface PartialScan {
  readonly fromSeq: number
  readonly inspectedEvents: number
}

interface SettledTailScan extends PartialScan {
  readonly revision: string
}

/**
 * How often a changed log is re-verified against its committed prefix digest.
 *
 * The verification itself is sound — the prefix digest is a rolling chain, so
 * proving "the first N events are still exactly what I committed" requires
 * reading those N events. What was not sound was doing it on *every* revision
 * change. A session that is still running appends an event every few seconds,
 * so its revision changes constantly, so every scan re-read the whole log from
 * seq 0 and never caught up with the log it was itself writing. On this machine
 * that pinned recovery at "never finishes" for a 20 MB session.
 *
 * A log rewrite is a catastrophic, once-ever event, so a bounded delay before
 * noticing it costs nothing real: `assertContiguous` still catches truncation
 * and holes on every single read, because a torn log cannot produce a
 * contiguous run starting at the cursor. Only the "prefix was silently
 * replaced with different bytes of the same length" case waits for this window.
 */
export const PREFIX_VALIDATION_INTERVAL_MS = 10 * 60_000

interface SessionRouteCache {
  readonly throughSeq: number
  readonly route?: DshRequestRouteSnapshot
}

export interface FreshV2ActivationResult {
  readonly status: 'ACTIVATED' | 'ALREADY_ACTIVATED'
  readonly observedSessions: number
}

export interface V2GapTurnSink {
  observeTurn(
    header: DshSessionHeader,
    events: readonly DshSessionEvent[],
    turnEndSeq: number,
    workspace: WorkspaceBindingPort,
    recovery: { readonly headerRevision: string; readonly observedLogPrefixDigest: string },
    inheritedRoute?: DshRequestRouteSnapshot,
  ): Promise<
    | { readonly status: 'OBSERVED' }
    | { readonly status: 'CHILD' }
    | { readonly status: 'UNAVAILABLE'; readonly healthCode: string }
  >
}

function lifecycleKey(header: DshSessionHeader): string {
  return deriveSessionLifecycleKey({
    rootSessionId: header.id,
    sessionCreatedAt: header.createdAt,
    sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
  })
}

function assertContiguous(events: readonly DshSessionEvent[], fromSeq: number): void {
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.seq !== fromSeq + index) throw new Error('SESSION_LOG_UNAVAILABLE')
  }
}

function activationTail(
  events: readonly DshSessionEvent[],
  activationFenceTime: number,
): DshSessionEvent | undefined {
  let openTurn = false
  let tail: DshSessionEvent | undefined
  let index = 0
  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.time >= activationFenceTime) break
    if (event.type === 'session/end-seed') {
      openTurn = false
    } else if (event.type === 'turn/start') {
      if (openTurn) throw new Error('SESSION_LOG_UNAVAILABLE')
      openTurn = true
    } else if (event.type === 'turn/end') {
      if (!openTurn) throw new Error('SESSION_LOG_UNAVAILABLE')
      openTurn = false
    }
    tail = event
  }
  if (!openTurn) return tail

  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'session/end-seed' || event.type === 'turn/end') {
      openTurn = false
      tail = event
      index += 1
      break
    }
  }
  if (openTurn) throw new Error('SESSION_NOT_QUIESCENT')
  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'turn/start') break
    tail = event
  }
  return tail
}

function rootsFromSnapshots(
  snapshots: readonly { readonly header: DshSessionHeader; readonly revision: string }[],
): RootSnapshot[] {
  const roots: RootSnapshot[] = []
  for (const snapshot of snapshots) {
    const classification = classifySessionRoot(snapshot.header)
    if (classification.status === 'CHILD') continue
    if (classification.status !== 'ROOT') throw new Error(classification.healthCode)
    roots.push({
      header: snapshot.header,
      revision: snapshot.revision,
      lifecycleKey: lifecycleKey(snapshot.header),
    })
  }
  return roots.sort((left, right) => left.lifecycleKey.localeCompare(right.lifecycleKey))
}

function v2TablesAreEmpty(domain: Run2skillV2Domain): boolean {
  return domain.table('turn_observations').size === 0
    && domain.table('session_batches').size === 0
    && domain.table('experience_intents').size === 0
    && domain.table('proposal_lineages').size === 0
    && domain.table('legacy_items').size === 0
}

function isUnverifiedInitialCursor(
  cursor: ReturnType<typeof GlobalV2Schema.parse>['sessions'][string] | undefined,
): boolean {
  return cursor !== undefined
    && cursor.observedThroughTurnEndSeq === 0
    && cursor.detectedThroughTurnEndSeq === 0
    && cursor.headerRevision === undefined
    && cursor.observedLogPrefixDigest === undefined
    && cursor.batchManifestBaseline?.afterTurnEndSeq === 0
}

/**
 * Enables v2 as a fresh product. Existing DSH Session history becomes the
 * activation fence; no v1-derived cache or Proposal is copied.
 */
export async function activateFreshRun2skillV2(
  domain: Run2skillV2Domain,
  reader: DshSessionGapReader,
  options: {
    readonly now?: () => string
    readonly signal?: AbortSignal
    readonly activationFenceTime?: number
  } = {},
): Promise<FreshV2ActivationResult> {
  const current = GlobalV2Schema.parse(domain.global.get())
  if (current.migration.phase === 'COMMITTED' && current.activation !== undefined) {
    return {
      status: 'ALREADY_ACTIVATED',
      observedSessions: Object.keys(current.activation.observerStartWatermarks).length,
    }
  }
  if (current.migration.phase !== 'NOT_STARTED' || !v2TablesAreEmpty(domain)) {
    throw new Error('V2_CACHE_NOT_EMPTY')
  }

  const listed = await reader.listSnapshots(options.signal)
  if (listed.status === 'UNAVAILABLE') throw new Error(listed.healthCode)
  const roots = rootsFromSnapshots(listed.snapshots)
  const observerStartWatermarks: Record<string, {
    nextSeq: number
    observedTailSeq: number
    headerRevision: string
  }> = {}
  const sessions: Record<string, {
    observedThroughTurnEndSeq: number
    detectedThroughTurnEndSeq: number
    headerRevision: string
    observedLogPrefixDigest: string
    openExperienceCarry: []
    updatedAt: string
  }> = {}
  const committedAt = options.now?.() ?? new Date().toISOString()

  for (const root of roots) {
    options.signal?.throwIfAborted()
    const read = await reader.readFrom(root.header.id, 0, options.signal)
    if (read.status === 'UNAVAILABLE') throw new Error(read.healthCode)
    assertContiguous(read.events, 0)
    if (read.events.length === 0) continue
    const tail = activationTail(read.events, options.activationFenceTime ?? Number.POSITIVE_INFINITY)
    if (tail === undefined) continue
    observerStartWatermarks[root.lifecycleKey] = {
      nextSeq: tail.seq + 1,
      observedTailSeq: tail.seq,
      headerRevision: root.revision,
    }
    sessions[root.lifecycleKey] = {
      observedThroughTurnEndSeq: tail.seq,
      detectedThroughTurnEndSeq: tail.seq,
      headerRevision: root.revision,
      observedLogPrefixDigest: deriveDshSessionLogPrefixDigest(read.events, tail.seq)!,
      openExperienceCarry: [],
      updatedAt: committedAt,
    }
  }

  const sourceFingerprint = sha256Utf8(canonicalJson({
    cutover: 'FRESH_V2',
    observerStartWatermarks,
  }))
  const activationFenceDigest = sha256Utf8(canonicalJson({
    sourceFingerprint,
    counts: EMPTY_COUNTS,
    committedAt,
  }))
  const emptyPending = deriveLegacyPendingProposalCatalogV2([])
  await domain.global.set(GlobalV2Schema.parse({
    ...current,
    migration: {
      schemaVersion: 1,
      phase: 'COMMITTED',
      source: current.migration.source,
      sourceFingerprint,
      counts: EMPTY_COUNTS,
      startedAt: committedAt,
      updatedAt: committedAt,
      committedAt,
      activationFenceDigest,
    },
    sessions,
    activation: {
      committedAt,
      sourceFingerprint,
      observerStartWatermarks,
      observerStartWatermarkDigest: sha256Utf8(canonicalJson(observerStartWatermarks)),
      legacyPendingCatalogDigest: emptyPending.digest,
      legacyPendingCandidateCount: 0,
    },
  }))
  return { status: 'ACTIVATED', observedSessions: Object.keys(observerStartWatermarks).length }
}

export class DshV2GapScanner {
  readonly #partial = new Map<string, PartialScan>()
  readonly #settledTails = new Map<string, SettledTailScan>()
  readonly #routeCache = new Map<string, SessionRouteCache>()
  // A Session whose durable log has a permanent hole can never satisfy
  // assertContiguous. Retrying it every batch (and every recovery attempt)
  // used to stall recovery for *all* Sessions, so remember it for this process
  // and keep scanning the rest. A repaired log is picked up after a restart.
  readonly #unreadable = new Set<string>()
  /**
   * When each Session's committed prefix was last proven intact, and which log
   * revision that proof covered. Absent means "never proven in this process",
   * which forces one verification up front.
   *
   * The revision is recorded here rather than read back from the cursor because
   * the cursor's `headerRevision` is advanced by every read — including the
   * incremental ones that prove nothing. Trusting it would mark an unverified
   * revision as verified and let a rewrite stay invisible forever.
   */
  readonly #prefixValidated = new Map<string, { at: number; revision: string }>()
  // A Session whose turns cannot be projected at all (an event this build has
  // no rule for, a broken turn boundary) behaves like an unreadable log: every
  // retry fails the same way, and letting it abort the batch used to stall
  // recovery for every other Session. Remember it for this process, record the
  // health code once so it reaches the UI and the plugin log, and keep going.
  readonly #unprojectable = new Set<string>()
  // Where the next batch starts. A batch that runs out of time slice breaks
  // *after* finishing one root, so whichever root sits first eats the whole
  // slice every time. When the first root needs a multi-gigabyte decompress and
  // has no closed Turn yet (the log of the Session that is being used right
  // now), it alone consumes the slice on every pass and the cursors of every
  // other Session never advance: the scan spins with the CPU pinned and reports
  // MORE forever. Rotating the start point guarantees every root gets a turn.
  #rotation = 0
  // A batch may end on the time slice before every root has been visited, so a
  // completed sweep is accumulated across batches. Without this, a batch that
  // broke on the slice always left "unvisited roots" and returned MORE forever
  // whenever any Session kept changing between batches — recovery never reached
  // COMPLETE again.
  readonly #sweepVisited = new Set<string>()
  readonly #now
  readonly #heapUsed
  readonly #activationFenceTime

  constructor(
    private readonly reader: DshSessionGapReader,
    private readonly domain: Run2skillV2Domain,
    private readonly sink: V2GapTurnSink,
    private readonly workspace: WorkspaceBindingPort,
    private readonly notices: RuntimeNotices,
    options: {
      readonly now?: () => number
      readonly heapUsed?: () => number
      readonly activationFenceTime?: number
    } = {},
  ) {
    this.#now = options.now ?? Date.now
    this.#heapUsed = options.heapUsed ?? (() => process.memoryUsage().heapUsed)
    this.#activationFenceTime = options.activationFenceTime ?? this.#now()
  }

  async ensureActivated(signal?: AbortSignal): Promise<GapScanResult> {
    signal?.throwIfAborted()
    try {
      await activateFreshRun2skillV2(
        this.domain,
        this.reader,
        {
          activationFenceTime: this.#activationFenceTime,
          ...(signal === undefined ? {} : { signal }),
        },
      )
      return this.#result('COMPLETE', 0, 0, 0, this.#heapUsed())
    } catch (error) {
      const candidateCode = error instanceof Error ? error.message : ''
      const healthCode = /^[A-Z][A-Z0-9_]{0,63}$/u.test(candidateCode)
        ? candidateCode
        : 'V2_ACTIVATION_UNAVAILABLE'
      this.notices.record({ healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), healthCode)
    }
  }

  async scanBatch(signal?: AbortSignal): Promise<GapScanResult> {
    signal?.throwIfAborted()
    const activation = await this.ensureActivated(signal)
    if (activation.status !== 'COMPLETE') return activation
    const listed = await this.reader.listSnapshots(signal)
    if (listed.status === 'UNAVAILABLE') {
      this.notices.record({ healthCode: listed.healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), listed.healthCode)
    }

    let roots: RootSnapshot[]
    try {
      roots = rootsFromSnapshots(listed.snapshots)
    } catch (error) {
      const healthCode = error instanceof Error ? error.message : 'ROOT_IDENTITY_UNAVAILABLE'
      this.notices.record({ healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), healthCode)
    }
    const rootKeys = new Set(roots.map(root => root.lifecycleKey))
    for (const key of this.#partial.keys()) if (!rootKeys.has(key)) this.#partial.delete(key)
    for (const key of this.#settledTails.keys()) if (!rootKeys.has(key)) this.#settledTails.delete(key)
    for (const key of this.#routeCache.keys()) if (!rootKeys.has(key)) this.#routeCache.delete(key)
    for (const key of this.#unreadable.keys()) if (!rootKeys.has(key)) this.#unreadable.delete(key)
    for (const key of this.#unprojectable.keys()) if (!rootKeys.has(key)) this.#unprojectable.delete(key)
    for (const key of this.#sweepVisited) if (!rootKeys.has(key)) this.#sweepVisited.delete(key)

    let processedSessions = 0
    let processedEvents = 0
    let maxReadFromLatencyMs = 0
    let peakHeapBytes = this.#heapUsed()
    const startedAt = this.#now()
    let lastVisited: RootSnapshot | undefined
    const sessions = GlobalV2Schema.parse(this.domain.global.get()).sessions

    // Start where the previous batch left off so one slow root cannot starve
    // the rest. Order within the rotation is preserved: this only decides who
    // goes first, never which Turn is older.
    const rotated = this.#rotation % Math.max(roots.length, 1)
    this.#rotation = rotated + 1
    const ordered = rotated === 0 ? roots : [...roots.slice(rotated), ...roots.slice(0, rotated)]

    for (const root of ordered) {
      if (processedSessions >= GAP_SCAN_MAX_SESSIONS || processedEvents >= GAP_SCAN_MAX_EVENTS) break
      signal?.throwIfAborted()
      this.#sweepVisited.add(root.lifecycleKey)
      const cursor = sessions[root.lifecycleKey]
      const unverifiedInitialCursor = isUnverifiedInitialCursor(cursor)
      const fromSeq = cursor === undefined || unverifiedInitialCursor
        ? 0
        : cursor.observedThroughTurnEndSeq + 1
      // A changed revision is not by itself evidence that the committed prefix
      // was rewritten — an append changes the revision too. Re-proving the
      // prefix costs a full read from seq 0, so do it on a timer instead of on
      // every append; `assertContiguous` below still rejects torn logs on every
      // read, and the timer still bounds how long a silent rewrite can hide.
      // Seed the trust anchor from the persisted cursor, but only when the log
      // still stands at the revision that cursor recorded. That equality is the
      // proof: nothing has touched the log since the digest was committed. If
      // the revision already moved, the seed is refused and the verification
      // runs — which is what keeps a rewrite that lands right after activation
      // from slipping through the interval.
      if (
        this.#prefixValidated.get(root.lifecycleKey) === undefined
        && cursor?.headerRevision !== undefined
        && cursor.headerRevision === root.revision
        && cursor.observedLogPrefixDigest !== undefined
      ) {
        this.#prefixValidated.set(root.lifecycleKey, {
          at: this.#now(), revision: cursor.headerRevision,
        })
      }
      const lastValidation = this.#prefixValidated.get(root.lifecycleKey)
      const prefixValidationDue = lastValidation === undefined
        || (lastValidation.revision !== root.revision
          && this.#now() - lastValidation.at >= PREFIX_VALIDATION_INTERVAL_MS)
      const mustValidatePrefix = cursor !== undefined
        && !unverifiedInitialCursor
        && prefixValidationDue
      const readFromSeq = mustValidatePrefix ? 0 : fromSeq
      const settledTail = this.#settledTails.get(root.lifecycleKey)
      if (
        !mustValidatePrefix
        && this.#partial.get(root.lifecycleKey) === undefined
        && settledTail?.fromSeq === fromSeq
        && settledTail.revision === root.revision
      ) {
        lastVisited = root
        continue
      }
      if (this.#unreadable.has(root.lifecycleKey)) {
        lastVisited = root
        continue
      }
      if (this.#unprojectable.has(root.lifecycleKey)) {
        lastVisited = root
        continue
      }
      const readStartedAt = this.#now()
      const read = await this.reader.readFrom(root.header.id, readFromSeq, signal)
      maxReadFromLatencyMs = Math.max(maxReadFromLatencyMs, this.#now() - readStartedAt)
      peakHeapBytes = Math.max(peakHeapBytes, this.#heapUsed())
      if (read.status === 'UNAVAILABLE') {
        this.notices.record({ healthCode: read.healthCode, sessionId: root.header.id })
        return this.#result(
          'UNAVAILABLE', processedSessions, processedEvents,
          maxReadFromLatencyMs, peakHeapBytes, read.healthCode,
        )
      }
      try {
        assertContiguous(read.events, readFromSeq)
      } catch {
        // One damaged historical Session must not lock recovery for every other
        // Session. Record the real health code once (so it reaches the UI and the
        // plugin log), remember it for this process, then keep going.
        this.#unreadable.add(root.lifecycleKey)
        this.notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: root.header.id })
        this.#partial.delete(root.lifecycleKey)
        this.#settledTails.delete(root.lifecycleKey)
        lastVisited = root
        continue
      }
      if (mustValidatePrefix) {
        const actual = deriveDshSessionLogPrefixDigest(read.events, cursor.observedThroughTurnEndSeq)
        if (actual === undefined || actual !== cursor.observedLogPrefixDigest) {
          this.notices.record({ healthCode: 'SESSION_LOG_ROLLBACK', sessionId: root.header.id })
          return this.#result(
            'UNAVAILABLE', processedSessions, processedEvents,
            maxReadFromLatencyMs, peakHeapBytes, 'SESSION_LOG_ROLLBACK',
          )
        }
        // The prefix still matches, so the log grew rather than changed. Record
        // the proof — and the revision it covered — so the next appends take the
        // cheap incremental path instead of re-reading everything again.
        this.#prefixValidated.set(root.lifecycleKey, { at: this.#now(), revision: root.revision })
      }
      const scanEvents = mustValidatePrefix
        ? read.events.filter(event => event.seq >= fromSeq)
        : read.events
      lastVisited = root
      if (scanEvents.length === 0) {
        this.#partial.delete(root.lifecycleKey)
        this.#settledTails.delete(root.lifecycleKey)
        await this.#updateRecoveryMetadata(root, cursor, read.events, mustValidatePrefix)
        continue
      }

      processedSessions += 1
      const saved = this.#partial.get(root.lifecycleKey)
      const startOffset = saved?.fromSeq === fromSeq ? saved.inspectedEvents : 0
      const remainingBudget = GAP_SCAN_MAX_EVENTS - processedEvents
      const inspectedThrough = Math.min(scanEvents.length, startOffset + remainingBudget)
      processedEvents += inspectedThrough - startOffset
      let turnSliceStart = 0
      let skipRoot = false
      let recoveredRouteEvents: readonly DshSessionEvent[] | undefined
      const cachedRoute = this.#routeCache.get(root.lifecycleKey)
      const cacheMatchesCursor = cursor !== undefined
        && cachedRoute?.throughSeq === cursor.observedThroughTurnEndSeq
      let inheritedRoute = cacheMatchesCursor ? cachedRoute.route : undefined
      let runningPrefixDigest = cursor?.observedLogPrefixDigest ?? DSH_SESSION_LOG_PREFIX_GENESIS
      runningPrefixDigest = extendDshSessionLogPrefixDigest(
        runningPrefixDigest,
        scanEvents.slice(0, startOffset),
      )
      for (let index = startOffset; index < inspectedThrough; index += 1) {
        const event = scanEvents[index]
        if (event !== undefined) {
          runningPrefixDigest = extendDshSessionLogPrefixDigest(runningPrefixDigest, [event])
        }
        if (event?.type !== 'turn/end') continue
        const turnEvents = scanEvents.slice(turnSliceStart, index + 1)
        const turnContainsRoute = turnEvents.some(candidate => candidate.type === 'request/header')
        // A Turn whose own slice carries no request/header has to inherit the
        // route from earlier in the same log. inheritedRouteBound used to be
        // true on the very first scan (cursor === undefined) while
        // inheritedRoute was still undefined, so this backfill never ran and
        // every such Turn was frozen as route-unavailable — that is where the
        // 419 ROUTE_UNAVAILABLE batches came from. Recover whenever the
        // inherited route is not actually usable.
        if (inheritedRoute?.complete !== true && !turnContainsRoute) {
          if (recoveredRouteEvents === undefined) {
            if (readFromSeq === 0) {
              recoveredRouteEvents = read.events
            } else {
              const routeReadStartedAt = this.#now()
              const routeRead = await this.reader.readFrom(root.header.id, 0, signal)
              maxReadFromLatencyMs = Math.max(maxReadFromLatencyMs, this.#now() - routeReadStartedAt)
              peakHeapBytes = Math.max(peakHeapBytes, this.#heapUsed())
              if (routeRead.status === 'UNAVAILABLE') {
                this.notices.record({ healthCode: routeRead.healthCode, sessionId: root.header.id })
                return this.#result(
                  'UNAVAILABLE', processedSessions, processedEvents,
                  maxReadFromLatencyMs, peakHeapBytes, routeRead.healthCode,
                )
              }
              try {
                assertContiguous(routeRead.events, 0)
              } catch {
                this.#unreadable.add(root.lifecycleKey)
                this.notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: root.header.id })
                skipRoot = true
                break
              }
              const actualPrefix = cursor === undefined
                ? undefined
                : deriveDshSessionLogPrefixDigest(routeRead.events, cursor.observedThroughTurnEndSeq)
              if (
                cursor?.observedLogPrefixDigest !== undefined
                && actualPrefix !== cursor.observedLogPrefixDigest
              ) {
                this.notices.record({ healthCode: 'SESSION_LOG_ROLLBACK', sessionId: root.header.id })
                return this.#result(
                  'UNAVAILABLE', processedSessions, processedEvents,
                  maxReadFromLatencyMs, peakHeapBytes, 'SESSION_LOG_ROLLBACK',
                )
              }
              recoveredRouteEvents = routeRead.events
            }
          }
          inheritedRoute = advanceDshRequestRouteV2(
            undefined,
            recoveredRouteEvents,
            cursor?.observedThroughTurnEndSeq ?? 0,
          )
        }
        inheritedRoute = advanceDshRequestRouteV2(inheritedRoute, turnEvents, event.seq)
        const observed = await this.sink.observeTurn(
          read.header,
          turnEvents,
          event.seq,
          this.workspace,
          { headerRevision: root.revision, observedLogPrefixDigest: runningPrefixDigest },
          inheritedRoute,
        )
        if (observed.status !== 'OBSERVED') {
          // One Session this build cannot project must not abort the whole
          // batch; that is what kept recovery DEGRADED forever. Fall back to
          // leaving this Session unscanned and keep the rest moving.
          const healthCode = observed.status === 'UNAVAILABLE'
            ? observed.healthCode
            : 'ROOT_IDENTITY_UNAVAILABLE'
          this.notices.record({ healthCode, sessionId: root.header.id, turnEndSeq: event.seq })
          this.#unprojectable.add(root.lifecycleKey)
          skipRoot = true
          break
        }
        this.#routeCache.set(root.lifecycleKey, {
          throughSeq: event.seq,
          ...(inheritedRoute === undefined ? {} : { route: inheritedRoute }),
        })
        turnSliceStart = index + 1
      }

      if (skipRoot) {
        this.#partial.delete(root.lifecycleKey)
        this.#settledTails.delete(root.lifecycleKey)
        lastVisited = root
        continue
      }

      if (inspectedThrough < scanEvents.length) {
        this.#partial.set(root.lifecycleKey, { fromSeq, inspectedEvents: inspectedThrough })
        this.#settledTails.delete(root.lifecycleKey)
      } else {
        this.#partial.delete(root.lifecycleKey)
        if (turnSliceStart < inspectedThrough) {
          this.#settledTails.set(root.lifecycleKey, {
            fromSeq,
            inspectedEvents: inspectedThrough,
            revision: root.revision,
          })
        } else {
          this.#settledTails.delete(root.lifecycleKey)
        }
      }
      await this.#updateRecoveryMetadata(root, cursor, read.events, mustValidatePrefix)
      if (this.#now() - startedAt >= GAP_SCAN_TIME_SLICE_MS) break
    }

    const partial = [...this.#partial.entries()].sort(([left], [right]) => left.localeCompare(right))[0]
    const hasUnvisitedRoots = this.#sweepVisited.size < roots.length
    if (partial !== undefined || hasUnvisitedRoots) {
      // The next batch starts where this one stopped, so the relay point has to
      // follow the rotated order rather than the fixed root list.
      const [key, progress] = partial ?? [lastVisited?.lifecycleKey ?? 'global', { fromSeq: 0, inspectedEvents: 0 }]
      return {
        status: 'MORE',
        cursor: { lifecycleKey: key, nextSeq: progress.fromSeq + progress.inspectedEvents },
        processedSessions,
        processedEvents,
        maxReadFromLatencyMs,
        peakHeapBytes,
      }
    }
    this.#sweepVisited.clear()
    return this.#result(
      'COMPLETE', processedSessions, processedEvents,
      maxReadFromLatencyMs, peakHeapBytes,
    )
  }

  async #updateRecoveryMetadata(
    root: RootSnapshot,
    previous: ReturnType<typeof GlobalV2Schema.parse>['sessions'][string] | undefined,
    readEvents: readonly DshSessionEvent[],
    fullRead: boolean,
  ): Promise<void> {
    const store = Run2skillV2GlobalStore.for(this.domain)
    await store.runExclusive(async current => {
      const cursor = current.sessions[root.lifecycleKey]
      if (cursor === undefined) return { value: undefined }
      let digest: string | undefined
      if (fullRead || previous === undefined) {
        digest = deriveDshSessionLogPrefixDigest(readEvents, cursor.observedThroughTurnEndSeq)
      } else if (
        previous.observedLogPrefixDigest !== undefined
        && cursor.observedThroughTurnEndSeq >= previous.observedThroughTurnEndSeq
      ) {
        digest = extendDshSessionLogPrefixDigest(
          previous.observedLogPrefixDigest,
          readEvents.filter(event => event.seq <= cursor.observedThroughTurnEndSeq),
        )
      }
      if (digest === undefined) return { value: undefined }
      if (
        cursor.headerRevision === root.revision
        && cursor.observedLogPrefixDigest === digest
      ) {
        // Nothing changed: rewriting the whole global (tens of MB) on every
        // append of an active Session only burns I/O and invites EPERM.
        return { value: undefined }
      }
      return {
        value: undefined,
        global: {
          ...current,
          sessions: {
            ...current.sessions,
            [root.lifecycleKey]: {
              ...cursor,
              headerRevision: root.revision,
              observedLogPrefixDigest: digest,
            },
          },
        },
      }
    })
  }

  #result(
    status: 'COMPLETE' | 'UNAVAILABLE',
    processedSessions: number,
    processedEvents: number,
    maxReadFromLatencyMs: number,
    peakHeapBytes: number,
    healthCode?: string,
  ): GapScanResult {
    return status === 'UNAVAILABLE'
      ? {
          status, healthCode: healthCode ?? 'RECOVERY_UNAVAILABLE', processedSessions,
          processedEvents, maxReadFromLatencyMs, peakHeapBytes,
        }
      : { status, processedSessions, processedEvents, maxReadFromLatencyMs, peakHeapBytes }
  }
}
