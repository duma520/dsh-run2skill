/**
 * How much history would a repair actually recover?
 *
 * The 510 historical batches are frozen with complete:false, and nothing recomputes
 * them. Before spending a version on a backfill, count what a backfill could reach:
 * per Session, how many observed Turns sit AFTER the last frozen batch. Those are
 * the only Turns a re-run could turn into a new batch - everything earlier would
 * need the frozen batch itself to be recomputed, which the storage layer forbids.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const path = join(homedir(), '.dsh', 'storages', 'run2skill_v2.json')
const raw = JSON.parse(readFileSync(path, 'utf8'))
const t = raw.tables ?? raw

const observations = Object.values(t.turn_observations ?? {})
const batches = Object.values(t.batches ?? t.session_batches ?? {})
const cursors = Object.values(raw.global?.sessions ?? {})

const bySession = new Map()
for (const o of observations) {
  const list = bySession.get(o.sessionLifecycleKey) ?? []
  list.push(o)
  bySession.set(o.sessionLifecycleKey, list)
}

const lastBatchSeq = new Map()
for (const b of batches) {
  const prev = lastBatchSeq.get(b.sessionLifecycleKey) ?? 0
  lastBatchSeq.set(b.sessionLifecycleKey, Math.max(prev, b.lastTurnEndSeq ?? 0))
}

const rows = []
for (const [key, list] of bySession) {
  const seqs = list.map(o => o.turnEndSeq).sort((a, b) => a - b)
  const complete = list.filter(o => o.complete === true)
  const completeSeqs = complete.map(o => o.turnEndSeq).sort((a, b) => a - b)
  const last = lastBatchSeq.get(key) ?? 0
  rows.push({
    key,
    observed: seqs.length,
    completeObserved: completeSeqs.length,
    lastFrozenSeq: last,
    completeAfterLastBatch: completeSeqs.filter(s => s > last).length,
    maxSeq: seqs.at(-1) ?? 0,
  })
}

rows.sort((a, b) => b.completeAfterLastBatch - a.completeAfterLastBatch)

const recoverable = rows.filter(r => r.completeAfterLastBatch >= 5)
const anyRecoverable = rows.filter(r => r.completeAfterLastBatch > 0)

console.log(JSON.stringify({
  file: path,
  observations: observations.length,
  batches: batches.length,
  sessionsWithObservations: bySession.size,
  cursors: cursors.length,
  sessionsWithAtLeastFiveCompleteTurnsAfterLastBatch: recoverable.length,
  sessionsWithAnyCompleteTurnAfterLastBatch: anyRecoverable.length,
  totalCompleteTurnsAfterLastBatch: rows.reduce((sum, r) => sum + r.completeAfterLastBatch, 0),
  top: recoverable.slice(0, 8),
}, null, 2))
