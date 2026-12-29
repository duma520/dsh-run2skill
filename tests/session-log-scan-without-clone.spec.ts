import { describe, expect, it } from 'vitest'
import { DshSessionGapReader } from '../src/adapters/dsh-session/gap-reader.js'
import type {
  DshSessionEvent,
  DshSessionHeader,
  DshSessionReadHandlePort,
  DshSessionPersistencePort,
} from '../src/adapters/dsh-session/types.js'

function header(id: string): DshSessionHeader {
  return { version: 0, id, createdAt: 1_000 }
}

function events(count: number): DshSessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'user/message',
    seq: index,
    time: 1_000 + index,
    data: { id: `m-${index}`, source: { kind: 'user' }, content: [] },
  }))
}

/**
 * A handle that reports reads but hands back the *same* array instance every time,
 * so a clone made by the reader is observable as a different reference.
 */
function handleFixture(payload: readonly DshSessionEvent[]): {
  handle: DshSessionReadHandlePort
  reads: { count: number; closed: boolean }
} {
  const reads = { count: 0, closed: false }
  return {
    reads,
    handle: {
      header: header('session-a'),
      async read() {
        reads.count += 1
        return { eventState: 'detached', events: payload }
      },
      async close() {
        reads.closed = true
      },
    },
  }
}

function persistenceWith(handle: DshSessionReadHandlePort): DshSessionPersistencePort {
  return {
    async list() {
      return [{ header: handle.header, revision: 'rev-1' }]
    },
    async open() {
      return handle
    },
  }
}

describe('changesWorkingDirectory', () => {
  it('does not clone the events it scans', async () => {
    // The scan returns a boolean, so "did it clone?" is invisible from outside —
    // unless the payload contains something structuredClone refuses to carry.
    // A function in `data` makes any clone throw, which is what makes this test
    // able to fail if the implementation ever routes back through readFrom.
    const payload = events(3)
    const poisoned = payload.map((event, index) => (
      index === 1
        ? { ...event, data: { ...(event.data as Record<string, unknown>), fn: () => 1 } }
        : event
    )) as unknown as DshSessionEvent[]
    const { handle, reads } = handleFixture(poisoned)
    const reader = new DshSessionGapReader(persistenceWith(handle))

    const changed = await reader.changesWorkingDirectory('session-a')

    expect(changed).toBe(false)
    expect(reads.count).toBe(1)
    expect(reads.closed).toBe(true)

    // Control: the cloning path really does choke on the same payload, so the
    // assertion above is not passing for an unrelated reason.
    const viaRead = await reader.readFrom('session-a', 0)
    expect(viaRead.status).toBe('UNAVAILABLE')
  })

  it('reports true when the log records a working-directory change', async () => {
    const payload: DshSessionEvent[] = [
      ...events(2),
      { type: 'working-directory/change', seq: 9, time: 1_009, data: { cwd: 'relative/x' } },
    ]
    const { handle } = handleFixture(payload)
    const reader = new DshSessionGapReader(persistenceWith(handle))

    expect(await reader.changesWorkingDirectory('session-a')).toBe(true)
  })

  it('answers undefined, not false, when the log cannot be read', async () => {
    const payload = events(2)
    const { handle } = handleFixture(payload)
    const reader = new DshSessionGapReader({
      ...persistenceWith(handle),
      async open() {
        throw new Error('gone')
      },
    })

    // "Unknown" must never be collapsed into "never changed": the caller only
    // treats an explicit false as dormant, so a lie here would hide a Session.
    expect(await reader.changesWorkingDirectory('session-a')).toBeUndefined()
  })
})
