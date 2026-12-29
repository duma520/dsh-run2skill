import { createReadStream } from 'node:fs'
import { access, opendir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { canonicalJson } from '../../domain/learn/identity.js'
import { sha256Utf8 } from '../../domain/observe/hashing.js'
import type { SessionBatchV2 } from '../../domain/v2/index.js'
import {
  DshContextFileSystemObservationError,
  listStableContextDirectory,
  parseDshContextFileSystem,
  readStableContextFile,
  type DshContextFileSystemPort,
  type DshContextFileSystemTarget,
} from '../dsh-filesystem/context-filesystem.js'
import type { StockSkillRuntimeConfiguration } from './stock-root-contract.js'
import { mapWithConcurrency } from '../bounded-concurrency.js'

const EMPTY_DIGEST = sha256Utf8(canonicalJson([]))
const ROOT_MANIFEST_POLICY_VERSION = 'effective-filesystem-root-set-v1'
const CONTEXT_ROOT_MANIFEST_POLICY_VERSION = 'effective-context-filesystem-root-set-v1'
const DEFAULT_ROOT_MANIFEST_POLICY = Object.freeze({
  maxRootEntries: 16_384,
  maxCandidateFiles: 4_096,
  maxTotalBytes: 128 * 1024 * 1024,
  maxDurationMs: 20_000,
  maxCatalogDurationMs: 180_000,
  readConcurrency: 16,
})

/**
 * Ceilings are judgement thresholds, not performance targets: a pass that needs
 * 500 ms still finishes in 500 ms, because nothing waits for the ceiling. They
 * exist to stop a runaway scan, so the only question they answer is "did this
 * pass finish, or did it hang?".
 *
 * Measured on this machine (2026-12-01, v1.29.1, after listing was made
 * concurrent): the user-dsh root pass finished at **5007 ms against a 5000 ms
 * ceiling** - seven milliseconds over, work complete, baseline thrown away - and
 * the runtime catalog finished at 60528 ms and 80274 ms against 60000 ms. Those
 * are not hangs; they are the real cost of ~1300 IPC round trips through the
 * host filesystem port (147 entries x ~9 calls each). Reading the same 147
 * SKILL.md files straight off local disk takes 35 ms, so the gap is the IPC
 * layer, not the filesystem.
 *
 * Hence the ceilings now sit above the observed worst case instead of just
 * below it. Raising a ceiling cannot make a fast pass slow; it only stops
 * discarding passes that already did the work.
 */
interface RootManifestPolicy {
  readonly maxRootEntries: number
  readonly maxCandidateFiles: number
  readonly maxTotalBytes: number
  readonly maxDurationMs: number
  /**
   * Wall-clock ceiling for the runtime catalog probe, kept separate from
   * `maxDurationMs` on purpose.
   *
   * The catalog reads and re-reads every installed Skill (145 on this machine) to
   * prove the snapshot is stable, so it costs an order of magnitude more than a
   * root pass. Sharing one deadline meant the two root passes spent the budget
   * first and the catalog was then rejected by `withBudgetDeadline`, which
   * surfaced as `root manifest budget exceeded: deadline` and froze the baseline
   * right after the root manifest itself had started to succeed.
   */
  readonly maxCatalogDurationMs: number
  /**
   * How many root entries are read at once while building the manifest.
   *
   * Reading them one by one was the reason no baseline ever completed: a real
   * `~/.dsh/skills` tree holds ~145 Skills and one full pass took 9.8 s on this
   * machine, while `maxDurationMs` is 5 s **shared between two passes and the
   * runtime catalog probe**. Every capture therefore blew the deadline, threw
   * the (then message-less) budget error, and stored `complete: false` forever.
   * The work is almost pure file I/O, so overlapping it is the fix rather than
   * raising the deadline: 145 tiny reads concurrently finish far below budget.
   */
  readonly readConcurrency: number
}

interface EffectiveRoot {
  readonly source: 'project-dsh' | 'project-agents' | 'custom' | 'user-dsh' | 'user-agents' | 'bundled'
  readonly rank: 100 | 200 | 300 | 400 | 500 | 600
  readonly path: string
  readonly skipSystem?: boolean
}

interface RootEntry {
  readonly source: EffectiveRoot['source']
  readonly rank: EffectiveRoot['rank']
  readonly rootIdentityDigest: string
  readonly name: string
  readonly layout: 'BUNDLE' | 'FLAT'
  readonly contentDigest: string
}

interface ScannedRoot {
  readonly source: EffectiveRoot['source']
  readonly rank: EffectiveRoot['rank']
  readonly rootIdentityDigest: string
  readonly state: 'ABSENT' | 'DIRECTORY'
  readonly resolvedIdentityDigest?: string
  readonly entries: readonly RootEntry[]
}

/**
 * Budget exhaustion used to be a bare `Error`, so `BASELINE_THREW` logged
 * `detail: ""` — a capture failed and nothing said why. There are eight distinct
 * throw sites (root-entry count, candidate count, total bytes, wall clock, the
 * Promise.race deadline, path escape, aborted read, non-directory root) and they
 * are not the same problem at all: a count overflow means the skill tree is
 * genuinely huge, a wall-clock overflow means we ran out of milliseconds, and a
 * path escape means the root moved under us. Name the one that fired.
 */
class RootManifestBudgetError extends Error {
  constructor(readonly limit: string) {
    super(`root manifest budget exceeded: ${limit}`)
    this.name = 'RootManifestBudgetError'
  }
}

class RootManifestBudget {
  readonly #deadline: number
  readonly #startedAt: number
  readonly #limitMs: number
  #rootEntries = 0
  #candidateFiles = 0
  #totalBytes = 0

  constructor(private readonly policy: RootManifestPolicy, durationMs: number = policy.maxDurationMs) {
    this.#startedAt = Date.now()
    this.#limitMs = durationMs
    this.#deadline = this.#startedAt + durationMs
  }

  /**
   * How long this budget has been open, and the ceiling it was given.
   *
   * A bare "runtime catalog deadline" cannot say whether the stage missed by 50 ms
   * or by five minutes, and those two need opposite fixes (shave the pass vs. raise
   * the ceiling). Both numbers go into the thrown message for the same reason the
   * stage name did.
   */
  timing(): string {
    return `${Date.now() - this.#startedAt}ms of ${this.#limitMs}ms`
  }

  remainingMs(): number {
    this.assertTime()
    return Math.max(1, this.#deadline - Date.now())
  }

  maxReadBytes(): number {
    return this.policy.maxTotalBytes
  }

  /** Per-entry read parallelism; see `RootManifestPolicy.readConcurrency`. */
  get readConcurrency(): number {
    return this.policy.readConcurrency
  }

  observeRootEntry(): void {
    this.assertTime()
    this.#rootEntries += 1
    if (this.#rootEntries > this.policy.maxRootEntries) throw new RootManifestBudgetError('root entries')
  }

  observeCandidate(): void {
    this.assertTime()
    this.#candidateFiles += 1
    if (this.#candidateFiles > this.policy.maxCandidateFiles) throw new RootManifestBudgetError('candidate files')
  }

  observeBytes(bytes: number): void {
    this.assertTime()
    this.#totalBytes += bytes
    if (this.#totalBytes > this.policy.maxTotalBytes) throw new RootManifestBudgetError('total bytes')
  }

  assertTime(): void {
    if (Date.now() > this.#deadline) throw new RootManifestBudgetError('wall clock')
  }
}

export interface DshV2RuntimeCatalogManifestPort {
  observeRuntimeCatalog(sessionLifecycleKey: string): Promise<{
    readonly complete: boolean
    readonly runtimeCatalogDigest: string
  }>
  observeOwnershipCatalog?(sessionLifecycleKey: string): Promise<{
    readonly complete: boolean
    readonly runtimeCatalogDigest: string
    readonly candidates: readonly {
      readonly candidateId: string
      readonly name: string
      readonly provider: string
      readonly source: string
      readonly scope: 'PROJECT' | 'USER'
      readonly writable: boolean
      readonly targetPathDigest?: string
      readonly bodyDigest: string
    }[]
  }>
}

export interface DshV2RootManifestAdapterOptions {
  readonly resolveSession: (sessionLifecycleKey: string) => {
    readonly cwd?: string | undefined
    /** Exact `agent.ctx.get('fs')` value for this Session lifecycle. */
    readonly filesystem?: unknown
    readonly configuration: StockSkillRuntimeConfiguration
  } | undefined
  readonly runtimeCatalog: DshV2RuntimeCatalogManifestPort
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly currentEnvironment?: () => Readonly<Record<string, string | undefined>>
  readonly homeDirectory?: () => string
  readonly now?: () => number
  /**
   * Why a capture came back unavailable. Every failure branch below returns the
   * same shape (`complete: false` plus the empty placeholder digests), so the
   * stored batch alone can never say which check failed — and the Host used to
   * lose the answer entirely because the catch swallowed it. This callback is
   * observation only: it never changes what capture returns.
   */
  readonly reportUnavailable?: (
    reason: BaselineUnavailableReason,
    sessionLifecycleKey: string,
    detail?: string,
  ) => void
  /** @internal Allows deterministic boundary tests; Host wiring uses the frozen default policy. */
  readonly internalPolicy?: Partial<RootManifestPolicy>
}

/** One fixed slug per failure branch, so log greps stay stable. */
export type BaselineUnavailableReason =
  | 'BASELINE_SESSION_UNAVAILABLE'
  | 'BASELINE_FILESYSTEM_UNAVAILABLE'
  | 'BASELINE_ROOT_MANIFEST_UNAVAILABLE'
  | 'BASELINE_ROOT_MANIFEST_UNSTABLE'
  | 'BASELINE_RUNTIME_INCOMPLETE'
  | 'BASELINE_RUNTIME_DIGEST_INVALID'
  | 'BASELINE_THREW'

function absent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function canonicalPath(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function expandDshHome(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2))
  return path
}

function resolveDshHomeCompatible(
  configured: string | undefined,
  environmentValue: string | undefined,
  home: string,
): string {
  const selected = configured
    ?? (environmentValue !== undefined && environmentValue.trim().length > 0
      ? environmentValue
      : join(home, '.dsh'))
  return resolve(expandDshHome(selected, home))
}

async function projectRoot(cwd: string, budget: RootManifestBudget): Promise<string> {
  const initial = resolve(cwd)
  let current = initial
  while (true) {
    try {
      await withBudgetDeadline(access(join(current, '.git')), budget)
      return current
    } catch (error) {
      if (error instanceof RootManifestBudgetError) throw error
      const parent = dirname(current)
      if (parent === current) return initial
      current = parent
    }
  }
}

async function stableContextPathExists(
  filesystem: DshContextFileSystemPort,
  path: string,
  budget: RootManifestBudget,
): Promise<boolean> {
  const lexicalBefore = await withBudgetDeadline(filesystem.lstat(path), budget)
  if (lexicalBefore === undefined) return false
  if (lexicalBefore.type === 'symlink' || lexicalBefore.version.length === 0) {
    throw new DshContextFileSystemObservationError('Unsafe context filesystem project marker')
  }
  const target = await withBudgetDeadline(filesystem.resolve(path), budget)
  if (target.targetKey.length === 0) throw new DshContextFileSystemObservationError('Invalid context filesystem project marker')
  const before = await withBudgetDeadline(filesystem.stat(target), budget)
  const after = await withBudgetDeadline(filesystem.stat(target), budget)
  const lexicalAfter = await withBudgetDeadline(filesystem.lstat(path), budget)
  if (before === undefined || after === undefined || lexicalAfter === undefined
    || before.version !== lexicalBefore.version || after.version !== before.version
    || after.type !== before.type || after.size !== before.size
    || lexicalAfter.version !== lexicalBefore.version || lexicalAfter.type !== lexicalBefore.type
    || lexicalAfter.size !== lexicalBefore.size) {
    throw new DshContextFileSystemObservationError('Context filesystem project marker changed')
  }
  return true
}

async function contextProjectRoot(
  filesystem: DshContextFileSystemPort,
  cwd: string,
  budget: RootManifestBudget,
): Promise<string> {
  const initial = resolve(cwd)
  let current = initial
  while (true) {
    if (await stableContextPathExists(filesystem, join(current, '.git'), budget)) return current
    const parent = dirname(current)
    if (parent === current) return initial
    current = parent
  }
}

function withinRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (!path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && path !== '..' && !isAbsolute(path))
}

async function withBudgetDeadline<T>(
  operation: Promise<T>,
  budget: RootManifestBudget,
  // Names the stage in the thrown message. Without it both the root passes and the
  // catalog probe reported a bare "deadline", which is exactly the ambiguity that
  // sent the last two rounds of debugging after the wrong stage.
  stage: string = 'root manifest',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new RootManifestBudgetError(`${stage} deadline after ${budget.timing()}`)),
          budget.remainingMs(),
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readCandidate(
  path: string,
  resolvedRoot: string,
  budget: RootManifestBudget,
): Promise<string | undefined> {
  let target
  try {
    target = await withBudgetDeadline(realpath(path), budget)
  } catch (error) {
    if (absent(error)) return undefined
    throw error
  }
  if (!withinRoot(resolvedRoot, target)) throw new RootManifestBudgetError('path escape')
  budget.observeCandidate()
  const hash = createHash('sha256')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new RootManifestBudgetError('read deadline')), budget.remainingMs())
  try {
    for await (const chunk of createReadStream(target, { signal: controller.signal })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      budget.observeBytes(bytes.byteLength)
      hash.update(bytes)
    }
    return hash.digest('hex')
  } catch (error) {
    if (controller.signal.aborted) throw new RootManifestBudgetError('read aborted')
    if (absent(error)) return undefined
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function scanRoot(root: EffectiveRoot, budget: RootManifestBudget): Promise<ScannedRoot> {
  const rootIdentityDigest = sha256Utf8(canonicalJson({
    policyVersion: ROOT_MANIFEST_POLICY_VERSION,
    source: root.source,
    rank: root.rank,
    path: canonicalPath(root.path),
  }))
  let resolvedRoot
  try {
    resolvedRoot = await withBudgetDeadline(realpath(root.path), budget)
  } catch (error) {
    if (absent(error)) return { source: root.source, rank: root.rank, rootIdentityDigest, state: 'ABSENT', entries: [] }
    throw error
  }
  const rootInfo = await withBudgetDeadline(stat(resolvedRoot), budget)
  if (!rootInfo.isDirectory()) throw new RootManifestBudgetError('root not a directory')
  let directory
  try {
    directory = await withBudgetDeadline(opendir(root.path), budget)
  } catch (error) {
    if (absent(error)) return { source: root.source, rank: root.rank, rootIdentityDigest, state: 'ABSENT', entries: [] }
    throw error
  }
  const result: RootEntry[] = []
  const listed: { name: string, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean }[] = []
  try {
    while (true) {
      const entry = await withBudgetDeadline(directory.read(), budget)
      if (entry === null) break
      listed.push({ name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile(), isSymbolicLink: entry.isSymbolicLink() })
    }
  } finally {
    await withBudgetDeadline(directory.close(), budget).catch(() => undefined)
  }
  // Same reason as `scanContextRoot`: reading entries one at a time made a single
  // pass cost ~9.8 s against a 5 s budget shared by two passes, so no baseline
  // could ever complete. Listing first and then overlapping the per-entry reads
  // keeps the observations identical while finishing far inside the deadline.
  const scanned = await mapWithConcurrency(listed, budget.readConcurrency, async (entry) => {
    budget.observeRootEntry()
    if (root.skipSystem === true && entry.name === '.system') return undefined
    const path = join(root.path, entry.name)
    let kind: 'directory' | 'file' | undefined
    if (entry.isDirectory) kind = 'directory'
    else if (entry.isFile) kind = 'file'
    else if (entry.isSymbolicLink) {
      try {
        const target = await withBudgetDeadline(stat(path), budget)
        if (target.isDirectory()) kind = 'directory'
        else if (target.isFile()) kind = 'file'
      } catch (error) {
        if (!absent(error)) throw error
      }
    }
    const layout: 'BUNDLE' | 'FLAT' | undefined = kind === 'directory'
      ? 'BUNDLE'
      : kind === 'file' && entry.name.endsWith('.md') ? 'FLAT' : undefined
    if (layout === undefined) return undefined
    const contentDigest = await readCandidate(
      layout === 'BUNDLE' ? join(path, 'SKILL.md') : path,
      resolvedRoot,
      budget,
    )
    if (contentDigest === undefined) return undefined
    return { source: root.source, rank: root.rank, rootIdentityDigest, name: entry.name, layout, contentDigest }
  })
  for (const entry of scanned) if (entry !== undefined) result.push(entry)
  budget.assertTime()
  result.sort((left, right) => left.name.localeCompare(right.name) || left.layout.localeCompare(right.layout))
  return {
    source: root.source,
    rank: root.rank,
    rootIdentityDigest,
    state: 'DIRECTORY',
    resolvedIdentityDigest: sha256Utf8(canonicalJson({ resolvedRoot: canonicalPath(resolvedRoot) })),
    entries: result,
  }
}

function contextTargetDigest(target: DshContextFileSystemTarget): string {
  return sha256Utf8(canonicalJson({ targetKey: target.targetKey }))
}

async function scanContextRoot(
  filesystem: DshContextFileSystemPort,
  root: EffectiveRoot,
  budget: RootManifestBudget,
): Promise<ScannedRoot> {
  // Every deadline inside this root names the root. A bare "root manifest deadline"
  // cannot say whether the 147-Skill user root or the one-Skill asar root stalled,
  // and that ambiguity is what made the previous rounds inspect the wrong root.
  const stage = `root manifest ${root.source}`
  const declaredTarget = await withBudgetDeadline(filesystem.resolve(root.path), budget, stage)
  if (declaredTarget.targetKey.length === 0) throw new DshContextFileSystemObservationError('Invalid context filesystem root')
  const targetDigest = contextTargetDigest(declaredTarget)
  const rootIdentityDigest = sha256Utf8(canonicalJson({
    policyVersion: CONTEXT_ROOT_MANIFEST_POLICY_VERSION,
    source: root.source,
    rank: root.rank,
    targetIdentityDigest: targetDigest,
  }))
  const directory = await withBudgetDeadline(listStableContextDirectory(filesystem, root.path), budget, stage)
  if (directory === undefined) {
    return { source: root.source, rank: root.rank, rootIdentityDigest, state: 'ABSENT', entries: [] }
  }
  if (directory.target.targetKey !== declaredTarget.targetKey) {
    throw new DshContextFileSystemObservationError('Context filesystem root identity changed')
  }
  const result: RootEntry[] = []
  // One entry at a time was the whole problem: 145 Skills, 9.8 s per pass, and the
  // 5 s budget is shared by two passes plus the runtime catalog probe, so every
  // capture timed out. Overlap the per-entry work instead - it is almost pure I/O.
  const read = await mapWithConcurrency(directory.entries, budget.readConcurrency, async (entry) => {
    budget.observeRootEntry()
    if (root.skipSystem === true && entry.name === '.system') return undefined
    const path = join(root.path, entry.name)
    const lexical = await withBudgetDeadline(filesystem.lstat(path), budget, stage)
    if (lexical === undefined) throw new DshContextFileSystemObservationError('Context filesystem root entry disappeared')
    // A skill root may legitimately contain links, and `scanRoot` follows them,
    // so the context scanner must agree or the two disagree on the same tree. A
    // single dangling link (a link whose target was deleted) used to throw here
    // and make every baseline capture fail with no way to tell why. Follow the
    // link instead and skip it when the target is gone; a link that resolves
    // outside the observed root is still rejected by readStableContextFile's
    // containment check below, so following cannot read outside the root.
    let effective = lexical
    if (lexical.type === 'symlink') {
      // Check containment on the link's own resolved target before following it:
      // a link that points outside the observed root must still fail closed, and
      // doing it here keeps that guarantee independent of what the entry happens
      // to contain.
      const followed = await withBudgetDeadline(filesystem.resolve(path), budget, stage)
      if (!filesystem.contains(directory.target, followed)) {
        throw new DshContextFileSystemObservationError('Context filesystem root entry escapes its root')
      }
      const stat = await withBudgetDeadline(filesystem.stat(followed), budget, stage)
      if (stat === undefined) return undefined
      effective = stat
    }
    const layout = effective.type === 'directory'
      ? 'BUNDLE' as const
      : effective.type === 'file' && entry.name.endsWith('.md') ? 'FLAT' as const : undefined
    if (layout === undefined) return undefined
    const candidate = await withBudgetDeadline(readStableContextFile(
      filesystem,
      layout === 'BUNDLE' ? join(path, 'SKILL.md') : path,
      { maxBytes: budget.maxReadBytes(), containWithin: directory.target },
    ), budget, stage)
    if (candidate === undefined) return undefined
    budget.observeCandidate()
    budget.observeBytes(candidate.bytes.byteLength)
    const contentDigest = createHash('sha256').update(candidate.bytes).digest('hex')
    return { source: root.source, rank: root.rank, rootIdentityDigest, name: entry.name, layout, contentDigest }
  })
  for (const entry of read) if (entry !== undefined) result.push(entry)
  budget.assertTime()
  result.sort((left, right) => left.name.localeCompare(right.name) || left.layout.localeCompare(right.layout))
  return {
    source: root.source,
    rank: root.rank,
    rootIdentityDigest,
    state: 'DIRECTORY',
    resolvedIdentityDigest: targetDigest,
    entries: result,
  }
}

function validDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value)
}

/** Captures the path-free ownership baseline for one exact Session lifecycle. */
export class DshV2RootManifestAdapter {
  readonly #initialEnvironment: Readonly<Record<string, string | undefined>>
  readonly #currentEnvironment: () => Readonly<Record<string, string | undefined>>
  readonly #homeDirectory: () => string
  readonly #now: () => number
  readonly #policy: RootManifestPolicy

  constructor(private readonly options: DshV2RootManifestAdapterOptions) {
    const environment = options.environment ?? process.env
    this.#initialEnvironment = { ...environment }
    this.#currentEnvironment = options.currentEnvironment
      ?? (options.environment === undefined ? () => process.env : () => environment)
    this.#homeDirectory = options.homeDirectory ?? homedir
    this.#now = options.now ?? Date.now
    this.#policy = { ...DEFAULT_ROOT_MANIFEST_POLICY, ...options.internalPolicy }
    if (!Object.values(this.#policy).every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new TypeError('Invalid v2 root manifest policy')
    }
  }

  /**
   * The effective ceilings, for tests that need to assert *what* they are.
   *
   * The values are otherwise private, and a test cannot meaningfully check "the
   * default budget fits this machine" by reading a constant that someone could
   * drift away from what the adapter actually uses. Exposing the resolved policy
   * makes the assertion describe the same object the scan uses.
   */
  debugPolicy(): Readonly<RootManifestPolicy> {
    return { ...this.#policy }
  }

  async capture(sessionLifecycleKey: string): Promise<SessionBatchV2['batchManifestBaseline']> {
    const observedAt = new Date(this.#now()).toISOString()
    const unavailable = { observedAt, rootManifestDigest: EMPTY_DIGEST, runtimeCatalogDigest: EMPTY_DIGEST, complete: false }
    const report = (reason: BaselineUnavailableReason, detail?: string): typeof unavailable => {
      try {
        this.options.reportUnavailable?.(reason, sessionLifecycleKey, detail)
      } catch {
        // Observation must never turn a recoverable baseline failure into a throw.
      }
      return unavailable
    }
    try {
      const budget = new RootManifestBudget(this.#policy)
      const session = this.options.resolveSession(sessionLifecycleKey)
      if (session === undefined) return report('BASELINE_SESSION_UNAVAILABLE')
      const filesystem = session.configuration.usesContextFileSystem === true
        ? parseDshContextFileSystem(session.filesystem)
        : undefined
      if (session.configuration.usesContextFileSystem === true && filesystem === undefined) {
        return report('BASELINE_FILESYSTEM_UNAVAILABLE')
      }
      const first = await this.#rootManifest(session.cwd, session.configuration, budget, filesystem)
      // The catalog probe gets its own budget: it re-reads every installed Skill, so
      // charging it to the root-manifest ceiling guaranteed the deadline. Both are
      // still bounded, just bounded independently.
      const catalogBudget = new RootManifestBudget(this.#policy, this.#policy.maxCatalogDurationMs)
      let runtime: Awaited<ReturnType<DshV2RuntimeCatalogManifestPort['observeRuntimeCatalog']>>
      let ownershipCandidates: SessionBatchV2['batchManifestBaseline']['ownershipCandidates']
      if (this.options.runtimeCatalog.observeOwnershipCatalog === undefined) {
        runtime = await withBudgetDeadline(
          this.options.runtimeCatalog.observeRuntimeCatalog(sessionLifecycleKey),
          catalogBudget,
          'runtime catalog',
        )
      } else {
        const detailed = await withBudgetDeadline(
          this.options.runtimeCatalog.observeOwnershipCatalog(sessionLifecycleKey),
          catalogBudget,
          'runtime catalog',
        )
        runtime = detailed
        ownershipCandidates = [...detailed.candidates]
      }
      const second = await this.#rootManifest(
        session.cwd,
        session.configuration,
        // A fresh budget, not a shared one: the catalog probe now sits between the
        // two passes, so a shared deadline would already be spent by the time the
        // second pass starts and every capture would fail on the comparison pass.
        new RootManifestBudget(this.#policy),
        filesystem,
      )
      if (
        first === undefined
        || second === undefined
        || first !== second
        || !runtime.complete
        || !validDigest(runtime.runtimeCatalogDigest)
      ) {
        // Name the exact check, in the order capture fails them. "Unstable" and
        // "unavailable" are different problems: the first means the skill tree
        // moved between the two scans, the second means we never got a digest.
        const reason: BaselineUnavailableReason = first === undefined || second === undefined
          ? 'BASELINE_ROOT_MANIFEST_UNAVAILABLE'
          : first !== second
            ? 'BASELINE_ROOT_MANIFEST_UNSTABLE'
            : !runtime.complete
              ? 'BASELINE_RUNTIME_INCOMPLETE'
              : 'BASELINE_RUNTIME_DIGEST_INVALID'
        return {
          ...report(reason),
          runtimeCatalogDigest: validDigest(runtime.runtimeCatalogDigest) ? runtime.runtimeCatalogDigest : EMPTY_DIGEST,
        }
      }
      return {
        observedAt,
        rootManifestDigest: first,
        runtimeCatalogDigest: runtime.runtimeCatalogDigest,
        complete: true,
        ...(ownershipCandidates === undefined ? {} : { ownershipCandidates }),
      }
    } catch (error) {
      // Without the message a thrown capture is undiagnosable: the code says a
      // throw happened, never what threw. Truncated so one long stack cannot
      // bloat the log, and reduced to a single line so log greps stay usable.
      const detail = (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300)
      return report('BASELINE_THREW', detail)
    }
  }

  async #rootManifest(
    cwd: string | undefined,
    configuration: StockSkillRuntimeConfiguration,
    budget: RootManifestBudget,
    filesystem: DshContextFileSystemPort | undefined,
  ): Promise<string | undefined> {
    if (
      configuration.profile !== 'web'
      || configuration.presetId !== 'standard'
      || configuration.providerName.trim().length === 0
      || (configuration.usesContextFileSystem === true && filesystem === undefined)
    ) return undefined
    const home = this.#homeDirectory()
    const current = this.#currentEnvironment()
    if (
      configuration.configuredDshHome === undefined
      && resolveDshHomeCompatible(undefined, current.DSH_HOME, home)
        !== resolveDshHomeCompatible(undefined, this.#initialEnvironment.DSH_HOME, home)
    ) return undefined
    if (
      configuration.configuredAgentsHome === undefined
      && current.DSH_AGENTS_HOME !== this.#initialEnvironment.DSH_AGENTS_HOME
    ) return undefined
    if (
      configuration.configuredBundledSkillDir === undefined
      && current.DSH_BUNDLED_SKILL_DIR !== this.#initialEnvironment.DSH_BUNDLED_SKILL_DIR
    ) return undefined
    const roots: EffectiveRoot[] = []
    if (configuration.includeDefaultRoots && cwd !== undefined) {
      const project = filesystem === undefined
        ? await projectRoot(cwd, budget)
        : await contextProjectRoot(filesystem, cwd, budget)
      roots.push(
        { path: join(project, '.dsh', 'skills'), source: 'project-dsh', rank: 100 },
        { path: join(project, '.agents', 'skills'), source: 'project-agents', rank: 200 },
      )
    }
    roots.push(...configuration.customSkillDirs.map(path => ({ path: resolve(path), source: 'custom' as const, rank: 300 as const })))
    if (configuration.includeDefaultRoots) {
      const dshHome = resolveDshHomeCompatible(
        configuration.configuredDshHome,
        this.#initialEnvironment.DSH_HOME,
        home,
      )
      const agentsHome = configuration.configuredAgentsHome
        ?? this.#initialEnvironment.DSH_AGENTS_HOME
        ?? join(home, '.agents')
      roots.push(
        { path: join(dshHome, 'skills'), source: 'user-dsh', rank: 400, skipSystem: true },
        { path: join(resolve(agentsHome), 'skills'), source: 'user-agents', rank: 500 },
      )
    }
    const bundled = configuration.configuredBundledSkillDir
      ?? (configuration.includeDefaultRoots ? this.#initialEnvironment.DSH_BUNDLED_SKILL_DIR : undefined)
    if (bundled !== undefined) roots.push({ path: resolve(bundled), source: 'bundled', rank: 600 })
    // The roots are independent reads that only wait on the context filesystem
    // port, and they share one deadline. Scanning them one after another meant
    // the six roots could not overlap their round trips, so a slow `user-dsh`
    // root spent the whole budget alone and threw even though the other five
    // were done: "root manifest user-dsh deadline after 20476ms of 20000ms".
    // Overlap them; `mapWithConcurrency` writes results back by index, so the
    // digest still sees the roots in rank order.
    const scans = await mapWithConcurrency(roots, budget.readConcurrency, async root => (
      filesystem === undefined
        ? await scanRoot(root, budget)
        : await scanContextRoot(filesystem, root, budget)
    ))
    return sha256Utf8(canonicalJson({
      policyVersion: filesystem === undefined
        ? ROOT_MANIFEST_POLICY_VERSION
        : CONTEXT_ROOT_MANIFEST_POLICY_VERSION,
      providerName: configuration.providerName,
      includeDefaultRoots: configuration.includeDefaultRoots,
      roots: scans.map(scan => ({
        source: scan.source,
        rank: scan.rank,
        rootIdentityDigest: scan.rootIdentityDigest,
        state: scan.state,
        ...(scan.resolvedIdentityDigest === undefined ? {} : { resolvedIdentityDigest: scan.resolvedIdentityDigest }),
      })),
      entries: scans.flatMap(scan => scan.entries),
    }))
  }
}
