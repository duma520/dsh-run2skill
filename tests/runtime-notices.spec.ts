import { describe, expect, it } from 'vitest'
import { RuntimeNotices } from '../src/application/capture/runtime-notices.js'

describe('RuntimeNotices', () => {
  it('deduplicates by health code and signal coordinates without accepting text or paths', () => {
    const notices = new RuntimeNotices({ now: () => 1_000 })
    notices.record({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-1', turnEndSeq: 13 })
    notices.record({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-1', turnEndSeq: 13 })

    expect(notices.list()).toEqual([expect.objectContaining({ count: 2 })])
    expect(notices.list()[0]).not.toHaveProperty('message')
    expect(notices.list()[0]).not.toHaveProperty('path')
  })

  it('drops runtime extension fields instead of retaining caller data', () => {
    const notices = new RuntimeNotices()
    const tainted = {
      healthCode: 'WORK_ITEM_WRITE_FAILED',
      sessionId: 'session-1',
      turnEndSeq: 13,
      message: 'synthetic secret body',
      path: 'D:\\synthetic-private-path',
    }

    notices.record(tainted)

    expect(JSON.stringify(notices.list())).not.toContain('synthetic')
  })

  it('keeps the failure text while still aggregating by health code alone', () => {
    // A budget overrun, a schema rejection and a drain-limit stall all report
    // the same health code. Without the detail surviving aggregation, the log
    // cannot tell them apart after the fact.
    const notices = new RuntimeNotices({ now: () => 1_000 })
    notices.record({ healthCode: 'V2_PIPELINE_FAILED', sessionId: 'global', detail: 'first failure' })
    notices.record({ healthCode: 'V2_PIPELINE_FAILED', sessionId: 'global', detail: 'second failure' })

    const [notice] = notices.list()
    expect(notice?.count).toBe(2)
    expect(notice?.detail).toBe('second failure')
  })

  it('does not let the detail split one notice into two', () => {
    const notices = new RuntimeNotices({ now: () => 1_000 })
    notices.record({ healthCode: 'V2_PIPELINE_FAILED', sessionId: 'global', detail: 'a' })
    notices.record({ healthCode: 'V2_PIPELINE_FAILED', sessionId: 'global', detail: 'b' })

    expect(notices.list()).toHaveLength(1)
  })
  it('clears all unsaved notices for a signal after its WorkItem is durable', () => {
    const notices = new RuntimeNotices()
    notices.recordUnsaved({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-1', turnEndSeq: 13 })
    notices.recordUnsaved({ healthCode: 'REDACTION_UNAVAILABLE', sessionId: 'session-1', turnEndSeq: 13 })

    notices.clearSignal('session-1', 13)

    expect(notices.list()).toEqual([])
  })

  it('keeps generic health separate from confirmed unsaved signals', () => {
    const notices = new RuntimeNotices()
    notices.record({ healthCode: 'INGRESS_SATURATED', sessionId: 'session-1', turnEndSeq: 13 })
    notices.recordUnsaved({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-2', turnEndSeq: 14 })

    expect(notices.list().map(notice => notice.kind)).toEqual(['HEALTH', 'UNSAVED_SIGNAL'])
    expect(notices.unsavedCompletenessKnown()).toBe(true)
  })

  it('remembers when bounded retention evicts an unsaved signal', () => {
    const notices = new RuntimeNotices({ limit: 1 })
    notices.recordUnsaved({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-1', turnEndSeq: 13 })
    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-2' })

    expect(notices.unsavedCompletenessKnown()).toBe(false)
  })

  it('aggregates recovery health per session', () => {
    const notices = new RuntimeNotices()
    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })
    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })

    expect(notices.list()).toHaveLength(1)
    expect(notices.list()[0]?.count).toBe(2)
  })

  it('starts a new aggregate after the recovery window expires', () => {
    let now = 0
    const notices = new RuntimeNotices({ now: () => now, aggregationWindowMs: 30_000 })
    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })
    now = 30_001

    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })

    expect(notices.list()[0]).toMatchObject({ count: 1, firstObservedAt: 30_001 })
  })
  it('mirrors every recorded notice to the observability hook', () => {
    const seen: Array<{ healthCode: string; sessionId: string; count: number }> = []
    const notices = new RuntimeNotices({
      now: () => 1_000,
      onRecord: notice => { seen.push({ healthCode: notice.healthCode, sessionId: notice.sessionId, count: notice.count }) },
    })

    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })
    notices.record({ healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1' })

    expect(seen).toEqual([
      { healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1', count: 1 },
      { healthCode: 'SESSION_LOG_UNAVAILABLE', sessionId: 'session-1', count: 2 },
    ])
  })

  it('keeps recording notices when the observability hook throws', () => {
    const notices = new RuntimeNotices({
      now: () => 1_000,
      onRecord: () => { throw new Error('log sink offline') },
    })

    expect(() => notices.record({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'session-1' })).not.toThrow()
    expect(notices.list()).toContainEqual(expect.objectContaining({
      healthCode: 'WORK_ITEM_WRITE_FAILED', count: 1,
    }))
  })

})
