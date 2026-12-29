import { z } from 'zod'
import type { SilentConsolidationProgress } from '../../application/consolidation/silent-consolidation.js'
import type { ObserveRpcResult, ObserveSummaryRpcHandler } from './observe-summary-rpc.js'

export const CONSOLIDATION_STATUS_ENDPOINT = 'consolidation/status'
export const CONSOLIDATION_START_ENDPOINT = 'consolidation/start'

const request = z.object({ apiVersion: z.literal(1) }).strict()

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

const progressResponse = z.object({
  apiVersion: z.literal(1),
  phase: z.enum(['IDLE', 'WAITING_QUIET', 'RUNNING', 'DONE']),
  total: count,
  completed: count,
  succeeded: count,
  failed: count,
  running: count,
  remaining: count,
  percent: z.number().int().min(0).max(100),
  quietRemainingMs: count.optional(),
  lastError: z.string().optional(),
  startedAt: z.string().datetime({ offset: true }).optional(),
  finishedAt: z.string().datetime({ offset: true }).optional(),
}).strict()

export interface V2ConsolidationRpcRuntime {
  silentConsolidationStatus(): SilentConsolidationProgress
  startSilentConsolidation(): SilentConsolidationProgress
}

export interface V2ConsolidationRpcOptions {
  readonly runMutation: <T>(operation: () => Promise<T>) => Promise<T>
}

function failure(code: string, details: Record<string, unknown> = {}): ObserveRpcResult<never> {
  return { ok: false, error: { code, message: code.toLowerCase().replaceAll('_', ' '), details } }
}

/**
 * One-key silent consolidation: `consolidation/status` polls the run in
 * flight, `consolidation/start` kicks off the next one. The start call only
 * snapshots the eligible batches and returns, so it holds the host mutation
 * gate just long enough to read the Store rather than for the whole LLM run.
 */
export function createV2ConsolidationRpcHandler(
  getRuntime: () => V2ConsolidationRpcRuntime | undefined,
  options: V2ConsolidationRpcOptions,
  fallback?: ObserveSummaryRpcHandler,
): ObserveSummaryRpcHandler {
  return async (endpoint, payload, signal) => {
    if (endpoint !== CONSOLIDATION_STATUS_ENDPOINT && endpoint !== CONSOLIDATION_START_ENDPOINT) {
      return fallback === undefined ? failure('bad-request') : await fallback(endpoint, payload, signal)
    }
    if (!request.safeParse(payload).success) return failure('bad-request')
    if (signal.aborted) return failure('cancelled')
    const runtime = getRuntime()
    if (runtime === undefined) return failure('V2_RUNTIME_UNAVAILABLE')
    try {
      const value = endpoint === CONSOLIDATION_STATUS_ENDPOINT
        ? runtime.silentConsolidationStatus()
        : await options.runMutation(async () => runtime.startSilentConsolidation())
      return { ok: true, value: progressResponse.parse({ apiVersion: 1, ...value }) }
    } catch {
      return failure('CONSOLIDATION_UNAVAILABLE')
    }
  }
}
