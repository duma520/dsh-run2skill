/**
 * Replays one real Session's real TurnObservations through the real coordinator
 * and the real root-manifest adapter.
 *
 * The live machine never produced a complete baseline, so "just restart and look
 * at the log" cannot separate "the capture is broken" from "the capture is never
 * attempted". This probe answers that offline: it seeds the observations that are
 * already on disk, calls `prepareSessionWindow` exactly once (what the pre-step
 * hook would do at a Turn boundary), and then reports what the frozen batch
 * actually carries.
 */
import { readFileSync } from 'node:fs'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { SessionBatchCoordinator } from '../../src/application/batch/session-batch-coordinator.js'
import { DshV2RootManifestAdapter } from '../../src/adapters/dsh-skills/v2-root-manifest.js'
import type { StockSkillRuntimeConfiguration } from '../../src/adapters/dsh-skills/stock-root-contract.js'
import { TurnObservationV2Schema } from '../../src/domain/v2/index.js'
import { createMemoryRun2skillV2Domain } from '../../tests/support/memory-run2skill-v2-domain.js'

const missing = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error
  && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
const target = (path: string) => ({ targetKey: resolve(path), displayPath: resolve(path) })

const filesystem = {
  resolve: async (path: string, options?: { cwd?: string }) => {
    const lexical = resolve(options?.cwd ?? '', path)
    const suffix: string[] = []
    let probe = lexical
    for (;;) {
      try { return target(join(await realpath(probe), ...suffix)) } catch (error) {
        if (!missing(error)) throw error
        const parent = dirname(probe)
        if (parent === probe) return target(lexical)
        suffix.unshift(basename(probe))
        probe = parent
      }
    }
  },
  contains: (parent: { targetKey: string }, child: { targetKey: string }): boolean => {
    const path = relative(parent.targetKey, child.targetKey)
    return path === '' || (path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
      && !isAbsolute(path))
  },
  stat: async (value: { targetKey: string }) => {
    try {
      const info = await stat(value.targetKey)
      return {
        version: [info.dev, info.ino, info.mode, info.size, info.mtimeMs].join(':'),
        type: info.isFile() ? 'file' as const : info.isDirectory() ? 'directory' as const : 'other' as const,
        size: info.size,
      }
    } catch (error) { if (missing(error)) return undefined; throw error }
  },
  lstat: async (path: string, options?: { cwd?: string }) => {
    try {
      const info = await lstat(resolve(options?.cwd ?? '', path))
      return {
        version: [info.dev, info.ino, info.mode, info.size, info.mtimeMs].join(':'),
        type: info.isSymbolicLink() ? 'symlink' as const
          : info.isFile() ? 'file' as const : info.isDirectory() ? 'directory' as const : 'other' as const,
        size: info.size,
      }
    } catch (error) { if (missing(error)) return undefined; throw error }
  },
  readBytes: async (value: { targetKey: string }, _signal: AbortSignal | undefined, maxBytes: number) => {
    const bytes = await readFile(value.targetKey)
    if (bytes.byteLength > maxBytes) throw new Error('bounded read exceeded')
    return bytes
  },
  listDir: async (value: { targetKey: string }) => {
    const entries = await readdir(value.targetKey, { withFileTypes: true })
    return entries.map(entry => ({
      name: entry.name,
      type: entry.isFile() ? 'file' as const : entry.isDirectory() ? 'directory' as const : 'other' as const,
      target: target(join(value.targetKey, entry.name)),
    }))
  },
}

const home = homedir()
const store = JSON.parse(readFileSync(join(home, '.dsh', 'storages', 'run2skill_v2.json'), 'utf8')) as {
  tables: { turn_observations: Record<string, unknown> }
}
const observations = Object.values(store.tables.turn_observations).map(raw => TurnObservationV2Schema.parse(raw))

// Pick the Session that both froze batches and carries enough complete Turns to
// reach the threshold on its own, so the replay mirrors a real reachable path.
const bySession = new Map<string, typeof observations>()
for (const observation of observations) {
  const bucket = bySession.get(observation.sessionLifecycleKey) ?? []
  bucket.push(observation)
  bySession.set(observation.sessionLifecycleKey, bucket)
}
const chosen = [...bySession.entries()]
  .map(([key, list]) => ({ key, list: list.sort((l, r) => l.turnEndSeq - r.turnEndSeq) }))
  .filter(entry => entry.list.filter(item => item.completeness === 'COMPLETE').length >= 5)
  .sort((l, r) => r.list.length - l.list.length)[0]
if (chosen === undefined) {
  console.error('FAIL: no Session on this machine has five complete Turns to replay')
  process.exit(1)
}

const configuration: StockSkillRuntimeConfiguration = {
  profile: 'web',
  presetId: 'standard',
  providerName: 'filesystem',
  includeDefaultRoots: true,
  customSkillDirs: [],
  configuredDshHome: join(home, '.dsh'),
  configuredAgentsHome: join(home, '.agents'),
}

const reasons: string[] = []
const manifest = new DshV2RootManifestAdapter({
  resolveSession: () => ({
    cwd: resolve(process.cwd()),
    filesystem,
    configuration: { ...configuration, usesContextFileSystem: true },
  }),
  runtimeCatalog: { observeRuntimeCatalog: async () => ({ complete: true, runtimeCatalogDigest: 'a'.repeat(64) }) },
  environment: process.env,
  homeDirectory: () => home,
  reportUnavailable: (reason, key) => { reasons.push(`${reason}:${key}`) },
})

const domain = createMemoryRun2skillV2Domain()
const coordinator = new SessionBatchCoordinator(domain, {
  captureBaseline: key => manifest.capture(key),
  captureRouteSnapshot: async () => ({
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    policyVersion: 'probe-v1',
    maxInputBytes: 128 * 1024,
    maxOutputBytes: 8 * 1024,
  }),
  // Freeze at the real clock: `SessionBatchV2` rejects a baseline observed
  // after the batch freeze, and the manifest capture happens during the replay.
  now: () => Date.now(),
})

// Exactly what the agent/pre-step hook does once: prepare the window before any
// Turn of it has been observed.
const prepared = await coordinator.prepareSessionWindow(chosen.key)

let frozen
let recorded = 0
for (const observation of chosen.list) {
  const result = await coordinator.recordObservation(observation)
  recorded += 1
  if (result.batch !== undefined) frozen = result.batch
}

console.log(JSON.stringify({
  session: chosen.key,
  observationsReplayed: recorded,
  prepared,
  captureReasons: reasons,
  batchFrozen: frozen !== undefined,
  baselineComplete: frozen?.batchManifestBaseline.complete,
  baselineObservedAt: frozen?.batchManifestBaseline.observedAt,
  rootManifestDigestPrefix: frozen?.batchManifestBaseline.rootManifestDigest.slice(0, 12),
}, null, 2))

if (frozen === undefined) {
  console.error('FAIL: replaying the real observations did not freeze a batch')
  process.exit(1)
}
if (frozen.batchManifestBaseline.complete !== true) {
  console.error('FAIL: a batch prepared at the pre-Turn boundary still inherited an incomplete baseline')
  process.exit(1)
}
console.log('PASS: real observations replay into a batch with a complete baseline')
