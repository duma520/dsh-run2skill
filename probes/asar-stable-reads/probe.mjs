/**
 * Decisive end-to-end check for the ASAR inode fix.
 *
 * Runs INSIDE the Electron binary (ELECTRON_RUN_AS_NODE=1) so `process.versions.electron`
 * and `process.resourcesPath` are real, then drives the *built* plugin code against the
 * actual app.asar through a port backed by original-fs.
 *
 * Before the fix: listStableContextDirectory throws
 *   "Context filesystem directory changed before listing"
 * After the fix: it returns a stable listing.
 */
import { createRequire } from 'node:module'
import * as asarFs from 'node:fs'
import { join, relative, isAbsolute, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const originalFs = createRequire(import.meta.url)('original-fs')

const libUrl = pathToFileURL(process.argv[2]).href
const ctxfs = await import(libUrl)
const { stockDesktopSkillReads, listStableContextDirectory, readStableContextFile } = ctxfs

const archive = join(process.resourcesPath, 'app.asar')
const stockRoot = join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills')

function versionOf(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

const fake = {
  resolve: async (path) => ({ targetKey: path, displayPath: path }),
  contains: (parent, child) => {
    const rel = relative(parent.targetKey, child.targetKey)
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  },
  stat: async (target) => {
    const s = await asarFs.promises.stat(target.targetKey, { bigint: true })
    return { version: versionOf(s), type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other', size: Number(s.size) }
  },
  lstat: async (path) => {
    const s = await asarFs.promises.lstat(path, { bigint: true })
    return { version: versionOf(s), type: s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other', size: Number(s.size) }
  },
  readBytes: async (target, _signal, maxBytes) => {
    const buf = await asarFs.promises.readFile(target.targetKey)
    if (buf.byteLength > maxBytes) throw new Error('too large')
    return new Uint8Array(buf)
  },
  listDir: async (target) => {
    const names = await asarFs.promises.readdir(target.targetKey)
    const out = []
    for (const name of names) {
      const s = await asarFs.promises.stat(join(target.targetKey, name), { bigint: true })
      out.push({
        name,
        type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other',
        target: { targetKey: join(target.targetKey, name), displayPath: join(target.targetKey, name) },
        version: versionOf(s),
        size: Number(s.size),
      })
    }
    return out
  },
}

const wrapped = stockDesktopSkillReads(fake, stockRoot)

console.log('electron      :', process.versions.electron)
console.log('resourcesPath :', process.resourcesPath)
console.log('stockRoot     :', stockRoot)
console.log('wrapped       :', wrapped !== fake ? 'YES (fix applied)' : 'NO (still inert)')

// Raw evidence that the archive itself still fidgets without the wrapper.
const rawA = versionOf(await asarFs.promises.stat(stockRoot, { bigint: true }))
const rawB = versionOf(await asarFs.promises.stat(stockRoot, { bigint: true }))
console.log('raw stat twice:', rawA, '|', rawB, '->', rawA === rawB ? 'equal' : 'DIFFER')

try {
  const listed = await listStableContextDirectory(wrapped, stockRoot)
  console.log('listStableContextDirectory: OK')
  console.log('  version:', listed?.version)
  console.log('  entries:', listed?.entries.map(e => `${e.name}(${e.type})`).join(', '))

  const skillMd = join(stockRoot, 'dsh-doc', 'SKILL.md')
  const file = await readStableContextFile(wrapped, skillMd, { maxBytes: 4 * 1024 * 1024, containWithin: listed?.target })
  console.log('readStableContextFile     : OK, bytes =', file?.bytes.byteLength)
  console.log('RESULT: FIXED')
} catch (error) {
  console.log('FAILED:', error instanceof Error ? error.message : String(error))
  console.log('RESULT: STILL BROKEN')
  process.exitCode = 1
}
