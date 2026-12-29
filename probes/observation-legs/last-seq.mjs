import { decodeSessionLog } from './frames.mjs'
import { readdirSync, statSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const wanted = process.argv[2]
const root = join(homedir(), '.dsh', 'sessions')
for (const group of readdirSync(root)) {
  const gp = join(root, group)
  let gs
  try { gs = statSync(gp) } catch { continue }
  if (!gs.isDirectory()) continue
  for (const session of readdirSync(gp)) {
    if (wanted !== undefined && !session.includes(wanted)) continue
    const file = join(gp, session, 'session.v4.jsonl.zstd')
    if (!existsSync(file)) continue
    const st = statSync(file)
    const { text, frames, decoded } = decodeSessionLog(file)
    let maxTurnEnd = 0, turns = 0, maxSeq = 0
    for (const line of text.split('\n')) {
      if (line.length === 0) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      const seq = record.seq ?? 0
      if (seq > maxSeq) maxSeq = seq
      if (record.type === 'turn/end') { turns += 1; if (seq > maxTurnEnd) maxTurnEnd = seq }
    }
    console.log(JSON.stringify({ session, mtime: st.mtime.toISOString(), frames, decoded, maxSeq, turns, maxTurnEnd }))
  }
}
