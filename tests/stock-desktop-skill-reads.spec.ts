import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DshContextFileSystemPort } from '../src/adapters/dsh-filesystem/context-filesystem.js'

/**
 * `original-fs` is loaded through `createRequire`, which bypasses Vite's module graph, so the
 * only reliable seam is the `node:module` builtin itself.
 */
const archiveState = vi.hoisted(() => ({
  unpackedPresent: false,
  archive: '',
}))

vi.mock('node:module', () => ({
  createRequire: () => (specifier: string) => {
    if (specifier !== 'original-fs') throw new Error(`unexpected require ${specifier}`)
    return {
      promises: {
        lstat: async (path: string) => {
          if (path.startsWith(`${archiveState.archive}.unpacked`)) {
            if (!archiveState.unpackedPresent) {
              const missing = new Error('ENOENT') as NodeJS.ErrnoException
              missing.code = 'ENOENT'
              throw missing
            }
            return { dev: 7, ino: 99, size: 1, mtimeNs: 1, ctimeNs: 1, isFile: () => true }
          }
          return { dev: 7, ino: 42, size: 100, mtimeNs: 5, ctimeNs: 6, isFile: () => true }
        },
      },
    }
  },
}))

const { stockDesktopSkillReads } = await import('../src/adapters/dsh-filesystem/stock-desktop-skill-reads.js')

const resourcesRoot = 'D:\\unrelated\\resources'
const archive = join(resourcesRoot, 'app.asar')
archiveState.archive = archive
const stockRoot = join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills')
const skillDir = join(stockRoot, 'dsh-doc')

/** Mirrors Electron inside an ASAR: every probe synthesizes a fresh inode. */
function fickleFilesystem(): DshContextFileSystemPort {
  let issued = 0
  const target = (path: string) => ({ targetKey: path.toLowerCase(), displayPath: path })
  const next = () => `1:${++issued}:0:1795970563527:1795970563527`
  return {
    resolve: async (path: string) => target(path),
    contains: () => true,
    stat: async (t: { targetKey: string }) => ({
      version: next(),
      type: t.targetKey === skillDir.toLowerCase() ? 'directory' as const : 'file' as const,
    }),
    lstat: async () => ({ version: next(), type: 'directory' as const }),
    readBytes: async () => new Uint8Array(),
    listDir: async () => [],
  } as unknown as DshContextFileSystemPort
}

function enterElectron(): void {
  Object.defineProperty(process.versions, 'electron', { value: '30.0.0', configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: resourcesRoot, configurable: true })
}

afterEach(() => {
  archiveState.unpackedPresent = false
  delete (process.versions as { electron?: string }).electron
  delete (process as { resourcesPath?: string }).resourcesPath
})

describe('stockDesktopSkillReads', () => {
  it('stays inert outside Electron', async () => {
    const raw = fickleFilesystem()
    expect(stockDesktopSkillReads(raw, stockRoot)).toBe(raw)
  })

  it('stays inert when the stock root is not inside the archive', async () => {
    enterElectron()
    const raw = fickleFilesystem()
    expect(stockDesktopSkillReads(raw, 'D:\\unrelated\\skills')).toBe(raw)
  })

  /**
   * The regression this whole fix exists for: two probes of the same directory disagree on
   * `version`, which is what `listStableContextDirectory` reports as
   * "Context filesystem directory changed before listing".
   */
  it('reports an unchanged version for the same directory across probes', async () => {
    enterElectron()
    const wrapped = stockDesktopSkillReads(fickleFilesystem(), stockRoot) as DshContextFileSystemPort
    const path = stockRoot
    const first = await wrapped.stat({ targetKey: path, displayPath: path })
    const second = await wrapped.stat({ targetKey: path, displayPath: path })
    const viaLstat = await wrapped.lstat(path)
    expect(first?.version).toBe(second?.version)
    expect(viaLstat?.version).toBe(first?.version)
    expect(first?.version).toBe('7:42:100:5:6:')
  })

  it('still distinguishes distinct entries inside the archive', async () => {
    enterElectron()
    const wrapped = stockDesktopSkillReads(fickleFilesystem(), stockRoot) as DshContextFileSystemPort
    const rootVersion = (await wrapped.stat({ targetKey: stockRoot, displayPath: stockRoot }))?.version
    const childVersion = (await wrapped.stat({ targetKey: skillDir, displayPath: skillDir }))?.version
    expect(childVersion).not.toBe(rootVersion)
    expect(childVersion).toBe('7:42:100:5:6:dsh-doc')
  })

  it('leaves entries outside the stock root untouched', async () => {
    enterElectron()
    const wrapped = stockDesktopSkillReads(fickleFilesystem(), stockRoot) as DshContextFileSystemPort
    const outside = 'C:\\elsewhere\\SKILL.md'
    const info = await wrapped.stat({ targetKey: outside, displayPath: outside })
    expect(info?.version).toMatch(/^1:\d+:0:/)
  })

  it('refuses an unpacked archive layout instead of trusting a stale probe', async () => {
    enterElectron()
    archiveState.unpackedPresent = true
    const wrapped = stockDesktopSkillReads(fickleFilesystem(), stockRoot) as DshContextFileSystemPort
    await expect(wrapped.stat({ targetKey: stockRoot, displayPath: stockRoot }))
      .rejects.toThrow('Unexpected stock desktop Skill archive layout')
  })
})
