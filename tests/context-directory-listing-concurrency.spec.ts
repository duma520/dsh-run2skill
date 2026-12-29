import { basename } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  listStableContextDirectory,
  type DshContextFileSystemDirectoryEntry,
  type DshContextFileSystemPort,
} from '../src/adapters/dsh-filesystem/context-filesystem.js'

/**
 * `listStableContextDirectory` resolves every direct child through the filesystem
 * port, and on this machine one Skills root has 147 children. Doing that one at a
 * time cost seconds per listing while the whole baseline budget is 5 s, so the
 * listing timed out before any capture could complete.
 *
 * These two cases pin the property that actually matters: the fan-out happens
 * (otherwise the budget is blown again) and it is still deterministic (the
 * returned entries keep the order the port reported, so the digest cannot drift
 * between captures just because the timing changed).
 */

function entry(name: string): DshContextFileSystemDirectoryEntry {
  return {
    name,
    type: 'file',
    target: { targetKey: `${name}-key`, displayPath: `/${name}` },
    version: 'v1',
    size: 10,
  }
}

interface Probe {
  readonly port: DshContextFileSystemPort
  /** Highest number of per-entry `resolve` calls that were ever in flight together. */
  readonly peakInFlight: () => number
  /** Lets every blocked `resolve` finish; must be called or the listing never settles. */
  readonly release: () => void
}

/**
 * A port whose per-entry `resolve` blocks on a shared latch. The root's own
 * `resolve` (called with `'/skills'`) never blocks, so the listing always gets far
 * enough to start the fan-out.
 */
function latchedPort(names: readonly string[]): Probe {
  let inFlight = 0
  let peak = 0
  let released = false
  let openLatch = (): void => undefined
  const latch = new Promise<void>(resolve => { openLatch = resolve })

  const port: DshContextFileSystemPort = {
    contains: () => true,
    lstat: async () => ({ version: 'v1', type: 'directory' }),
    stat: async () => ({ version: 'v1', type: 'directory' }),
    resolve: async (input: string) => {
      const leaf = basename(input)
      if (names.includes(leaf)) {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await latch
        inFlight -= 1
      }
      return { targetKey: `${leaf}-key`, displayPath: input }
    },
    listDir: async () => names.map(entry),
    readBytes: async () => new Uint8Array(),
  }

  return {
    port,
    peakInFlight: () => peak,
    release: () => { released = true; openLatch() },
  }
}

describe('listStableContextDirectory', () => {
  it('resolves sibling entries concurrently instead of one at a time', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const probe = latchedPort(names)

    const listing = listStableContextDirectory(probe.port, '/skills')
    // A serial loop can only ever block on the first child, so the peak would stay
    // at 1; waiting a couple of turns is enough to let every lane start.
    await new Promise(resolve => setTimeout(resolve, 20))
    const peakBeforeRelease = probe.peakInFlight()

    probe.release()
    const result = await listing

    expect(peakBeforeRelease).toBeGreaterThan(1)
    expect(peakBeforeRelease).toBeLessThanOrEqual(16)
    expect(result?.entries).toHaveLength(names.length)
  })

  it('keeps the port order in the returned entries', async () => {
    const names = ['zeta', 'alpha', 'mike', 'bravo']
    const probe = latchedPort(names)

    const listing = listStableContextDirectory(probe.port, '/skills')
    probe.release()
    const result = await listing

    expect(result?.entries.map(item => item.name)).toEqual(names)
  })
})
