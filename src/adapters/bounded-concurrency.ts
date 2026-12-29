/**
 * Runs `worker` over `items` with at most `concurrency` in flight, preserving the
 * input order in the result. The first rejection wins and stops scheduling new
 * work, so a real failure still surfaces instead of being buried under a flood of
 * follow-up rejections.
 *
 * Both the root-manifest scan and the ownership catalog need this: on this machine
 * a single Skills root holds 146 directories, and reading them one at a time cost
 * 5.2 s per pass — four passes per baseline, which is what pushed the catalog past
 * its own deadline. The work is latency-bound (each directory costs one opendir
 * plus one read), so a modest fan-out removes almost all of it.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length }) as R[]
  let next = 0
  let failure: { error: unknown } | undefined
  const lanes = Math.max(1, Math.min(Math.trunc(concurrency), items.length))
  const runners = Array.from({ length: lanes }, async () => {
    while (true) {
      if (failure !== undefined) return
      const index = next
      next += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index] as T, index)
      } catch (error) {
        // Keep the first failure; later ones are almost always the same cause.
        failure ??= { error }
        return
      }
    }
  })
  await Promise.all(runners)
  if (failure !== undefined) throw failure.error
  return results
}
