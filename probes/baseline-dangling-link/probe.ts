/**
 * Proves the baseline capture survives this machine's real skill trees.
 *
 * `~/.agents/skills/ego-browser` is a junction whose target was deleted. The
 * context scanner used to throw on any link, so every capture on this machine
 * returned `complete: false` with no visible reason. This probe runs the real
 * adapter over the real trees instead of a fixture, so a regression shows up
 * here rather than after a restart.
 */
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { DshV2RootManifestAdapter } from '../../src/adapters/dsh-skills/v2-root-manifest.js'
import type { StockSkillRuntimeConfiguration } from '../../src/adapters/dsh-skills/stock-root-contract.js'

const missing = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error
  && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

const target = (path: string) => ({ targetKey: resolve(path), displayPath: resolve(path) })

/**
 * Mirrors the DSH `ctx.fs` port: `resolve` follows links through realpath and
 * re-attaches a missing suffix to the nearest existing ancestor; `stat` follows
 * links and reports absence as `undefined`; `lstat` does not follow.
 */
const filesystem = {
  resolve: async (path: string, options?: { cwd?: string }) => {
    const lexical = resolve(options?.cwd ?? '', path)
    const suffix: string[] = []
    let probe = lexical
    for (;;) {
      try {
        return target(join(await realpath(probe), ...suffix))
      } catch (error) {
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
        version: [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join(':'),
        type: info.isFile() ? 'file' as const : info.isDirectory() ? 'directory' as const : 'other' as const,
        size: info.size,
      }
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  },
  lstat: async (path: string, options?: { cwd?: string }) => {
    try {
      const info = await lstat(resolve(options?.cwd ?? '', path))
      return {
        version: [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join(':'),
        type: info.isSymbolicLink() ? 'symlink' as const
          : info.isFile() ? 'file' as const : info.isDirectory() ? 'directory' as const : 'other' as const,
        size: info.size,
      }
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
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
const project = resolve(process.cwd())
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
const adapter = new DshV2RootManifestAdapter({
  resolveSession: () => ({
    cwd: project,
    filesystem,
    configuration: { ...configuration, usesContextFileSystem: true },
  }),
  runtimeCatalog: { observeRuntimeCatalog: async () => ({ complete: true, runtimeCatalogDigest: 'a'.repeat(64) }) },
  environment: process.env,
  homeDirectory: () => home,
  reportUnavailable: (reason, key) => { reasons.push(`${reason}:${key}`) },
})

const first = await adapter.capture('sl_probe_dangling_link')
const second = await adapter.capture('sl_probe_dangling_link')

console.log(JSON.stringify({
  complete: first.complete,
  reasons,
  rootManifestDigest: first.rootManifestDigest,
  runtimeCatalogDigest: first.runtimeCatalogDigest,
  digestStableAcrossCaptures: first.rootManifestDigest === second.rootManifestDigest,
  candidates: first.ownershipCandidates?.length ?? 0,
}, null, 2))

if (!first.complete) {
  console.error('FAIL: capture is still incomplete on the real skill trees')
  process.exit(1)
}
if (!second.complete || first.rootManifestDigest !== second.rootManifestDigest) {
  console.error('FAIL: capture is not stable across two consecutive runs')
  process.exit(1)
}
console.log('PASS: real skill trees capture completely and stably')
