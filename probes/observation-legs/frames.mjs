// Session logs are written as a sequence of independent zstd frames (one per
// append), not one frame. `zstdDecompressSync` only reads the first frame, so
// anything that wants the whole log has to split on the magic number first.
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

export function decodeSessionLog(file) {
  const raw = readFileSync(file)
  const starts = []
  for (let i = 0; i + 4 <= raw.length; i += 1) {
    if (raw[i] === MAGIC[0] && raw[i + 1] === MAGIC[1] && raw[i + 2] === MAGIC[2] && raw[i + 3] === MAGIC[3]) {
      starts.push(i)
    }
  }
  const parts = []
  let decoded = 0
  for (const [index, start] of starts.entries()) {
    const end = index + 1 < starts.length ? starts[index + 1] : raw.length
    try {
      parts.push(zstdDecompressSync(raw.subarray(start, end)))
      decoded += 1
    } catch {
      // A frame that is still being written is unreadable; skipping it keeps the
      // rest of the log usable instead of failing the whole replay.
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length, decoded }
}
