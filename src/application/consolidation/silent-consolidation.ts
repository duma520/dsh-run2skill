import type { Run2skillV2Domain } from '../../adapters/dsh-storage/v2-types.js'
import {
  SessionBatchV2Schema,
  type SessionBatchV2,
} from '../../domain/v2/index.js'
import type {
  RetroactiveReopenResult,
  SessionBatchCoordinator,
} from '../batch/session-batch-coordinator.js'

export const SILENT_CONSOLIDATION_POLICY_VERSION = 'silent-consolidation-v1'
export const SILENT_CONSOLIDATION_DEFAULT_CONCURRENCY = 2
/** Reopen attempts per batch in one run (first try + one backed-off retry). */
export const SILENT_CONSOLIDATION_MAX_OUTER_ATTEMPTS = 2
export const SILENT_CONSOLIDATION_RETRY_BACKOFF_MS = 2_000
export const SILENT_CONSOLIDATION_POLL_MS = 500
/** Upper bound for one reopened batch to leave FROZEN/DETECTION_CLAIMED. */
export const SILENT_CONSOLIDATION_MAX_WAIT_MS = 15 * 60_000
export const SILENT_CONSOLIDATION_SESSION_IDLE_MS = 30 * 60_000

/**
 * Failure codes worth another reopen after the detector's own retry budget is
 * spent: they describe a transient transport / model-answer problem, not a
 * problem the batch itself carries. INVALID_DETECTOR_OUTPUT stays eligible
 * because a non-deterministic answer may land differently on a second run.
 */
const OUTER_RETRYABLE_FAILURE_CODES = new Set([
  'MODEL_STREAM_FAILED',
  'MODEL_TIMEOUT',
  'INVALID_DETECTOR_OUTPUT',
  'DETECTOR_COMMIT_FAILED',
])

const COMMITTED_STATES = new Set<SessionBatchV2['state']>([
  'COMMITTED_NONE', 'COMMITTED_DEFER', 'COMMITTED_READY',
])

export type SilentConsolidationPhase = 'IDLE' | 'WAITING_QUIET' | 'RUNNING' | 'DONE'

export interface SilentConsolidationProgress {
  /** IDLE = never started (or nothing to do), WAITING_QUIET = waiting for every Session to idle out. */
  readonly phase: SilentConsolidationPhase
  /** Batches selected when this run started. */
  readonly total: number
  /** Selected batches that reached a final outcome in this run (commit or failure). */
  readonly completed: number
  readonly succeeded: number
  readonly failed: number
  /** Reopened batches the detector is working on right now. */
  readonly running: number
  /** Durable NEEDS_ATTENTION batches still eligible for a retry (not counting running). */
  readonly remaining: number
  /** 0..100, completed / total. */
  readonly percent: number
  /** Only while WAITING_QUIET: milliseconds until every Session has been idle for `sessionIdleMs`. */
  readonly quietRemainingMs?: number
  readonly lastError?: string
  readonly startedAt?: string
  readonly finishedAt?: string
}

interface BatchTrack {
  status: 'PENDING' | 'RUNNING' | 'COMMITTED' | 'FAILED' | 'SKIPPED'
  attempts: number
  failureCode?: string
}

export interface SilentConsolidationServiceOptions {
  readonly domain: Run2skillV2Domain
  readonly coordinator: Pick<SessionBatchCoordinator, 'reopenForRetroactiveConsolidation'>
  /** Called after a batch is reopened so the pipeline wakes up and drains it. */
  readonly wake: () => void
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly pollMs?: number
  readonly concurrency?: number
  readonly maxOuterAttempts?: number
  readonly retryBackoffMs?: number
  readonly maxWaitMs?: number
  readonly sessionIdleMs?: number
}

/**
 * One-key silent consolidation: retries every eligible NEEDS_ATTENTION batch
 * (everything except ROUTE_UNAVAILABLE) with a fresh baseline captured while
 * all Sessions are idle. Each batch commits on its own, so an interrupted run
 * simply leaves the unprocessed batches in NEEDS_ATTENTION and a second click
 * picks them up.
 */
export class SilentConsolidationService {
  readonly #domain
  readonly #coordinator
  readonly #wake
  readonly #now
  readonly #sleep
  readonly #pollMs
  readonly #concurrency
  readonly #maxOuterAttempts
  readonly #retryBackoffMs
  readonly #maxWaitMs
  readonly #sessionIdleMs
  #phase: SilentConsolidationPhase = 'IDLE'
  #total = 0
  #completed = 0
  #succeeded = 0
  #failed = 0
  #running = 0
  #lastError: string | undefined
  #startedAt: string | undefined
  #finishedAt: string | undefined
  #tracks = new Map<string, BatchTrack>()
  #run: Promise<void> | undefined
  #disposed = false

  constructor(options: SilentConsolidationServiceOptions) {
    this.#domain = options.domain
    this.#coordinator = options.coordinator
    this.#wake = options.wake
    this.#now = options.now ?? Date.now
    this.#sleep = options.sleep
      ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) }))
    this.#pollMs = options.pollMs ?? SILENT_CONSOLIDATION_POLL_MS
    this.#concurrency = Math.max(1, Math.floor(options.concurrency ?? SILENT_CONSOLIDATION_DEFAULT_CONCURRENCY))
    this.#maxOuterAttempts = options.maxOuterAttempts ?? SILENT_CONSOLIDATION_MAX_OUTER_ATTEMPTS
    this.#retryBackoffMs = options.retryBackoffMs ?? SILENT_CONSOLIDATION_RETRY_BACKOFF_MS
    this.#maxWaitMs = options.maxWaitMs ?? SILENT_CONSOLIDATION_MAX_WAIT_MS
    this.#sessionIdleMs = options.sessionIdleMs ?? SILENT_CONSOLIDATION_SESSION_IDLE_MS
  }

  progress(): SilentConsolidationProgress {
    const total = this.#total
    const percent = total === 0 ? (this.#phase === 'DONE' || this.#phase === 'IDLE' ? 100 : 0) : Math.floor(this.#completed * 100 / total)
    return {
      phase: this.#phase,
      total,
      completed: this.#completed,
      succeeded: this.#succeeded,
      failed: this.#failed,
      running: this.#running,
      remaining: this.#eligibleBatches().length,
      percent,
      ...(this.#phase === 'WAITING_QUIET'
        ? { quietRemainingMs: this.#quietRemainingMsAt(this.#now()) }
        : {}),
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
      ...(this.#startedAt === undefined ? {} : { startedAt: this.#startedAt }),
      ...(this.#finishedAt === undefined ? {} : { finishedAt: this.#finishedAt }),
    }
  }

  /** Starts a run (or returns the progress of the run already in flight). */
  start(): SilentConsolidationProgress {
    if (this.#disposed) return this.progress()
    if (this.#run !== undefined) {
      // #phase flips to DONE inside #runAll's finally one microtask before the
      // handle is cleared; a click landing in that gap must start a new run,
      // not return the stale receipt of the one that just finished.
      if (this.#phase !== 'DONE') return this.progress()
      this.#run = undefined
    }
    const eligible = this.#eligibleBatches()
    this.#tracks = new Map(eligible.map(batch => [batch.batchId, { status: 'PENDING' as const, attempts: 0 }]))
    this.#total = eligible.length
    this.#completed = 0
    this.#succeeded = 0
    this.#failed = 0
    this.#running = 0
    this.#lastError = undefined
    this.#startedAt = new Date(this.#now()).toISOString()
    if (eligible.length === 0) {
      this.#phase = 'DONE'
      this.#finishedAt = this.#startedAt
      return this.progress()
    }
    this.#phase = 'WAITING_QUIET'
    this.#finishedAt = undefined
    const run = this.#runAll(eligible.map(batch => batch.batchId))
    this.#run = run.finally(() => {
      if (this.#run === run) this.#run = undefined
    })
    return this.progress()
  }

  /** Stops scheduling new work; the in-flight awaits settle on their own poll. */
  async dispose(): Promise<void> {
    this.#disposed = true
    await this.#run
  }

  async #runAll(batchIds: readonly string[]): Promise<void> {
    try {
      while (!this.#disposed) {
        const remainingMs = this.#quietRemainingMsAt(this.#now())
        if (remainingMs <= 0) break
        await this.#sleep(Math.min(remainingMs, this.#pollMs))
      }
      this.#phase = this.#disposed ? 'DONE' : 'RUNNING'
      if (this.#disposed) {
        this.#markSkippedPending('STOPPED')
        return
      }
      let next = 0
      const workers = Array.from(
        { length: Math.min(this.#concurrency, batchIds.length) },
        async () => {
          for (;;) {
            if (this.#disposed) return
            const index = next
            next += 1
            if (index >= batchIds.length) return
            await this.#processOne(batchIds[index]!)
          }
        },
      )
      await Promise.all(workers)
      if (this.#disposed) this.#markSkippedPending('STOPPED')
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error)
      this.#markSkippedPending('STOPPED')
    } finally {
      this.#phase = 'DONE'
      this.#finishedAt = new Date(this.#now()).toISOString()
      this.#running = 0
    }
  }

  #markSkippedPending(reason: string): void {
    for (const [batchId, track] of this.#tracks) {
      if (track.status === 'PENDING' || track.status === 'RUNNING') {
        this.#tracks.set(batchId, { ...track, status: 'SKIPPED', failureCode: track.failureCode ?? reason })
        this.#completed += 1
      }
    }
  }

  async #processOne(batchId: string): Promise<void> {
    let outerAttempt = 0
    let busyWaits = 0
    for (;;) {
      if (this.#disposed) return
      outerAttempt += 1
      let result: RetroactiveReopenResult
      try {
        result = await this.#coordinator.reopenForRetroactiveConsolidation(batchId)
      } catch {
        this.#settle(batchId, 'FAILED', 'REOPEN_FAILED')
        return
      }
      if (!result.reopened) {
        if (result.reason === 'SESSION_BUSY') {
          busyWaits += 1
          if (busyWaits * this.#pollMs >= this.#maxWaitMs) {
            this.#settle(batchId, 'FAILED', 'SESSION_BUSY')
            return
          }
          await this.#sleep(this.#pollMs)
          outerAttempt -= 1
          continue
        }
        if (result.reason === 'ROUTE_UNAVAILABLE') {
          this.#settle(batchId, 'SKIPPED', 'ROUTE_UNAVAILABLE')
          return
        }
        this.#settle(batchId, 'FAILED', result.reason ?? 'NOT_ELIGIBLE')
        return
      }
      const track = this.#tracks.get(batchId) ?? { status: 'PENDING', attempts: 0 }
      this.#tracks.set(batchId, { ...track, status: 'RUNNING', attempts: outerAttempt })
      this.#running += 1
      this.#wake()
      const terminal = await this.#waitForTerminal(batchId)
      this.#running = Math.max(0, this.#running - 1)
      if (terminal === undefined) {
        this.#settle(batchId, 'FAILED', this.#disposed ? 'STOPPED' : 'TIMEOUT')
        return
      }
      if (COMMITTED_STATES.has(terminal.state)) {
        this.#settle(batchId, 'COMMITTED')
        return
      }
      const failureCode = terminal.detector.failureCode ?? 'UNKNOWN'
      if (outerAttempt < this.#maxOuterAttempts && OUTER_RETRYABLE_FAILURE_CODES.has(failureCode)) {
        await this.#sleep(this.#retryBackoffMs * 2 ** (outerAttempt - 1))
        continue
      }
      this.#settle(batchId, 'FAILED', failureCode)
      return
    }
  }

  async #waitForTerminal(batchId: string): Promise<SessionBatchV2 | undefined> {
    const deadline = this.#now() + this.#maxWaitMs
    for (;;) {
      const batch = this.#readBatch(batchId)
      if (batch === undefined) return undefined
      if (batch.state !== 'FROZEN' && batch.state !== 'DETECTION_CLAIMED') return batch
      if (this.#disposed) return undefined
      if (this.#now() >= deadline) return undefined
      await this.#sleep(this.#pollMs)
    }
  }

  #settle(batchId: string, status: 'COMMITTED' | 'FAILED' | 'SKIPPED', failureCode?: string): void {
    const track = this.#tracks.get(batchId)
    if (track === undefined) return
    if (track.status === 'COMMITTED' || track.status === 'FAILED' || track.status === 'SKIPPED') return
    this.#tracks.set(batchId, { ...track, status, ...(failureCode === undefined ? {} : { failureCode }) })
    this.#completed += 1
    if (status === 'COMMITTED') this.#succeeded += 1
    else this.#failed += 1
  }

  #readBatch(batchId: string): SessionBatchV2 | undefined {
    return SessionBatchV2Schema.safeParse(this.#domain.table('session_batches').get(batchId)).data
  }

  #eligibleBatches(): SessionBatchV2[] {
    const eligible: SessionBatchV2[] = []
    for (const [, raw] of this.#domain.table('session_batches').entries()) {
      const parsed = SessionBatchV2Schema.safeParse(raw)
      if (!parsed.success) continue
      const batch = parsed.data
      if (batch.state !== 'NEEDS_ATTENTION') continue
      if (
        batch.routeSnapshot.failureCode === 'ROUTE_UNAVAILABLE'
        || batch.detector.failureCode === 'ROUTE_UNAVAILABLE'
      ) continue
      eligible.push(batch)
    }
    eligible.sort((left, right) => (
      left.sessionLifecycleKey.localeCompare(right.sessionLifecycleKey)
      || left.lastTurnEndSeq - right.lastTurnEndSeq
      || left.batchId.localeCompare(right.batchId)
    ))
    return eligible
  }

  #quietRemainingMsAt(now: number): number {
    let until = 0
    for (const cursor of Object.values(this.#domain.global.get().sessions)) {
      if (cursor.lastActivityAt === undefined) continue
      const deadline = Date.parse(cursor.lastActivityAt) + this.#sessionIdleMs
      if (!Number.isFinite(deadline)) continue
      if (deadline > until) until = deadline
    }
    return Math.max(0, until - now)
  }
}
