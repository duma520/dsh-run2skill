import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  DshContextFileSystemObservationError,
  parseDshContextFileSystem,
  type DshContextFileSystemPort,
} from './context-filesystem.js'

/**
 * Electron synthesizes a new inode for every `stat` inside an ASAR archive on **every**
 * platform, not only macOS. DSH derives its opaque version token from that inode
 * (`versionOf` = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`), so the directory probe
 * and the `lstat` it is compared against can never agree: `listStableContextDirectory`
 * rejects with "Context filesystem directory changed before listing" on every single
 * capture, and the whole baseline step stays dead. Measured on this machine inside
 * `app.asar`: lstat ino=1, first stat ino=2, second stat ino=3.
 *
 * The archive file itself is stable, so observe the physical archive version instead
 * and scope the rewrite to the archive's own path spellings.
 */
export function stockDesktopSkillReads(value: unknown, stockPresetSkillDir: string | undefined): unknown {
  if (process.versions.electron === undefined || stockPresetSkillDir === undefined
    || !('resourcesPath' in process) || typeof process.resourcesPath !== 'string') return value
  const archive = join(process.resourcesPath, 'app.asar')
  const root = stockPresetSkillDir
  // Only paths that actually live inside this archive can be rewritten; anything else
  // keeps the host's own version token untouched.
  const packagePath = relative(archive, root)
  if (packagePath.length === 0 || isAbsolute(packagePath)
    || packagePath === '..' || packagePath.startsWith(`..${sep}`)) return value

  const filesystem = parseDshContextFileSystem(value)
  if (filesystem === undefined) return value
  const originalFs = createRequire(import.meta.url)('original-fs') as typeof import('node:fs')

  /**
   * Returns the replacement version, or `undefined` when `path` is not an archive member and
   * the host's own token must be kept. Deciding by containment (not by comparing
   * `displayPath` with `targetKey`) matters: on Windows those two differ in letter case and
   * path normalization even for an unlinked file, which silently disabled this rewrite on
   * the very platform it is now needed on.
   */
  async function stableVersion(path: string): Promise<string | undefined> {
    const inside = relative(root, path)
    if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) return undefined
    // Unpacked files do not share the physical archive's version.
    const unpacked = await originalFs.promises.lstat(join(`${archive}.unpacked`, packagePath)).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    const stat = await originalFs.promises.lstat(archive, { bigint: true })
    if (unpacked !== undefined || !stat.isFile()) {
      throw new DshContextFileSystemObservationError('Unexpected stock desktop Skill archive layout')
    }
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${inside}`
  }

  const observation: DshContextFileSystemPort = {
    resolve: (path, options) => filesystem.resolve(path, options),
    contains: (parent, child) => filesystem.contains(parent, child),
    readBytes: (target, signal, maxBytes) => filesystem.readBytes(target, signal, maxBytes),
    listDir: (target, signal) => filesystem.listDir(target, signal),
    async stat(target, signal) {
      const info = await filesystem.stat(target, signal)
      if (info === undefined) return info
      const version = await stableVersion(target.targetKey)
      return version === undefined ? info : { ...info, version }
    },
    async lstat(path, options, signal) {
      const info = await filesystem.lstat(path, options, signal)
      // A link's own inode is real (only the archive *members* are synthesized), so leave it.
      if (info === undefined || !isAbsolute(path) || info.type === 'symlink') return info
      const version = await stableVersion(path)
      return version === undefined ? info : { ...info, version }
    },
  }
  return observation
}
