import { describe, expect, it, vi } from 'vitest'
import {
  isTransientStorageWriteError,
  openRun2skillV2Domain,
  retryTransientStorageWrite,
} from '../src/adapters/dsh-storage/v2-domain.js'
import type { Run2skillTable } from '../src/adapters/dsh-storage/types.js'
import type { Run2skillV2Domain } from '../src/adapters/dsh-storage/v2-types.js'

function epermError(): NodeJS.ErrnoException {
  const error = new Error("EPERM: operation not permitted, rename 'store/.tmp' -> 'store/run2skill_v2.json'") as NodeJS.ErrnoException
  error.code = 'EPERM'
  return error
}

describe('v2 storage transient write retry', () => {
  it('classifies EPERM/EBUSY/EACCES by code, nested cause, or message only', () => {
    expect(isTransientStorageWriteError(epermError())).toBe(true)
    expect(isTransientStorageWriteError({ message: 'write failed', cause: { code: 'EBUSY' } })).toBe(true)
    expect(isTransientStorageWriteError(new Error('EACCES when renaming'))).toBe(true)
    expect(isTransientStorageWriteError(new Error('validation failed'))).toBe(false)
    expect(isTransientStorageWriteError(undefined)).toBe(false)
  })

  it('retries transient failures with increasing backoff until success', async () => {
    const sleeps: number[] = []
    let attempts = 0
    const result = await retryTransientStorageWrite(async () => {
      attempts += 1
      if (attempts <= 2) throw epermError()
      return 'ok'
    }, async ms => { sleeps.push(ms) })
    expect(result).toBe('ok')
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([100, 200])
  })

  it('gives up after the bounded schedule and rethrows the original error', async () => {
    const sleeps: number[] = []
    let attempts = 0
    await expect(retryTransientStorageWrite(async () => {
      attempts += 1
      throw epermError()
    }, async ms => { sleeps.push(ms) })).rejects.toMatchObject({ code: 'EPERM' })
    expect(attempts).toBe(8)
    expect(sleeps).toEqual([100, 200, 400, 800, 1600, 2400, 2400])
  })

  it('does not retry non-transient errors', async () => {
    const sleep = vi.fn(async () => undefined)
    let attempts = 0
    await expect(retryTransientStorageWrite(async () => {
      attempts += 1
      throw new Error('schema invalid')
    }, sleep)).rejects.toThrow('schema invalid')
    expect(attempts).toBe(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('wraps opened domain so global.set and table.put retry, and update transforms only once', async () => {
    const globalFailures = { count: 2 }
    const putFailures = { count: 1 }
    const calls = { transform: 0, put: 0 }
    const map = new Map<string, number>([['a', 1]])
    const table: Run2skillTable<string, number> = {
      get: key => map.get(key),
      entries: () => map.entries(),
      keys: () => map.keys(),
      get size() { return map.size },
      put: async (key, value) => {
        calls.put += 1
        if (putFailures.count > 0) {
          putFailures.count -= 1
          throw epermError()
        }
        map.set(key, value)
      },
      delete: async key => map.delete(key),
      update: async () => { throw new Error('native update must not be replayed') },
    }
    const fakeDomain = {
      name: 'run2skill_v2' as const,
      global: {
        get: () => ({ schemaVersion: 1 }),
        set: async () => {
          if (globalFailures.count > 0) {
            globalFailures.count -= 1
            throw epermError()
          }
        },
      },
      table: () => table,
      close: vi.fn(async () => undefined),
    } as unknown as Run2skillV2Domain

    const domain = await openRun2skillV2Domain({
      storageDomain: { open: async () => fakeDomain as never },
    })
    await expect(domain.global.set({ schemaVersion: 1 } as never)).resolves.toBeUndefined()
    expect(globalFailures.count).toBe(0)

    const wrappedTable = domain.table('turn_observations') as unknown as Run2skillTable<string, number>
    await expect(wrappedTable.update('a', current => {
      calls.transform += 1
      return current + 1
    })).resolves.toBe(2)
    expect(calls.transform).toBe(1)
    expect(calls.put).toBe(2)
    expect(wrappedTable.get('a')).toBe(2)
    await expect(domain.close()).resolves.toBeUndefined()
  })
})
