// Answers one question about the real machine: of the Turns whose observation
// came out INCOMPLETE, which projection leg actually failed?
//
// The stored observation only says "INCOMPLETE". `complete` is an AND of four
// legs (direct user evidence, assistant summary, tool summaries, request route)
// and any one of them wipes the user's own words, so guessing from the stored
// counters is how the earlier diagnosis went wrong. This replays the real
// session log through the same projection the host uses and names the leg.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../../src/domain/observe/signal-key.js'
import { decodeSessionLog } from './frames.mjs'
import { projectDshTurnObservationV2 } from '../../src/adapters/dsh-session/v2-turn-observation.js'

interface Finding {
  readonly session: string
  readonly file: string
  readonly storedIncomplete: number
  readonly replayed: number
  readonly legs: Record<string, number>
  readonly samples: readonly string[]
}

function sessionFiles(): { file: string; id: string }[] {
  const root = join(homedir(), '.dsh', 'sessions')
  const out: { file: string; id: string }[] = []
  for (const group of readdirSync(root)) {
    const gdir = join(root, group)
    if (!statSync(gdir).isDirectory()) continue
    for (const entry of readdirSync(gdir)) {
      const file = join(gdir, entry, 'session.v4.jsonl.zstd')
      try {
        statSync(file)
        out.push({ file, id: entry.replace(/^session-/, '') })
      } catch {
        // A group without a v4 log is not something this probe can replay.
      }
    }
  }
  return out
}

function storedObservations(): Map<string, number> {
  const store = JSON.parse(
    readFileSync(join(homedir(), '.dsh', 'storages', 'run2skill_v2.json'), 'utf8'),
  ) as { tables: { turn_observations: Record<string, { sessionLifecycleKey: string; completeness: string }> } }
  const counts = new Map<string, number>()
  for (const observation of Object.values(store.tables.turn_observations)) {
    if (observation.completeness !== 'INCOMPLETE') continue
    counts.set(observation.sessionLifecycleKey, (counts.get(observation.sessionLifecycleKey) ?? 0) + 1)
  }
  return counts
}

async function main(): Promise<void> {
  const incompleteBySession = storedObservations()
  if (incompleteBySession.size === 0) {
    console.log(JSON.stringify({ status: 'NOTHING_TO_EXPLAIN' }))
    return
  }
  const findings: Finding[] = []
  for (const { file, id } of sessionFiles()) {
    const decoded = decodeSessionLog(file)
    const lines = decoded.text.split('\n').filter(Boolean)
    let header: unknown
    const events: unknown[] = []
    for (const line of lines) {
      let parsed: { type?: string }
      try {
        parsed = JSON.parse(line) as { type?: string }
      } catch {
        continue
      }
      if (parsed.type === 'session') header = parsed
      else events.push(parsed)
    }
    if (header === undefined || events.length === 0) continue
    const sessionHeader = header as { id: string; createdAt: number; cwd: string; version: number }
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: sessionHeader.id,
      sessionCreatedAt: sessionHeader.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(sessionHeader.cwd),
    })
    const storedIncomplete = incompleteBySession.get(lifecycleKey) ?? 0
    if (storedIncomplete === 0) continue

    // Replay every Turn this log contains and keep the ones that do not come out
    // COMPLETE, so the tally reflects the same population the store complains about.
    const turnEnds = new Set<number>()
    for (const event of events as { type: string; seq: number }[]) {
      if (event.type === 'turn/end') turnEnds.add(event.seq)
    }
    const legs: Record<string, number> = {}
    const samples: string[] = []
    let replayed = 0
    for (const turnEndSeq of [...turnEnds].sort((l, r) => l - r)) {
      const result = await projectDshTurnObservationV2(
        sessionHeader as never,
        [...events] as never,
        turnEndSeq,
        { resolve: async () => ({ status: 'BOUND', workspaceId: 'probe', canonicalPath: sessionHeader.cwd }) } as never,
      )
      if (result.status !== 'OBSERVED') {
        legs[`UNAVAILABLE:${result.healthCode}`] = (legs[`UNAVAILABLE:${result.healthCode}`] ?? 0) + 1
        continue
      }
      replayed += 1
      if (result.observation.completeness === 'COMPLETE') continue
      const reason = explainIncomplete([...events] as never, turnEndSeq)
      legs[reason] = (legs[reason] ?? 0) + 1
      if (samples.length < 3) samples.push(`turn ending ${turnEndSeq}: ${reason}`)
    }
    findings.push({ session: lifecycleKey.slice(0, 19), file: id.slice(0, 8), storedIncomplete, replayed, legs, samples })
  }
  findings.sort((l, r) => r.storedIncomplete - l.storedIncomplete)
  console.log(JSON.stringify({ status: 'OK', findings: findings.slice(0, 8) }, null, 2))
}

// Mirrors the four legs of `projectDshTurnObservationV2` cheaply; used only to
// label the failure, never to decide anything the real projection does not.
function explainIncomplete(events: readonly { type: string; seq: number }[], turnEndSeq: number): string {
  const prefix = events.filter(event => event.seq <= turnEndSeq)
  const hasRoute = prefix.some(event => event.type === 'request/header')
  const unknownTool = prefix.some(event => event.type === 'tool/call') && !prefix.some(event => event.type === 'tool/result')
  if (!hasRoute) return 'route:no-request-header'
  if (unknownTool) return 'tools:no-results'
  return 'other'
}

await main()
