import { describe, expect, it, vi } from 'vitest'
import {
  CONSOLIDATION_START_ENDPOINT,
  CONSOLIDATION_STATUS_ENDPOINT,
  createV2ConsolidationRpcHandler,
  type V2ConsolidationRpcRuntime,
} from '../src/adapters/dsh-connection/v2-consolidation-rpc.js'
import type { SilentConsolidationProgress } from '../src/application/consolidation/silent-consolidation.js'

const STARTED_AT = '2026-08-22T00:00:00.000Z'

function runningProgress(overrides?: Partial<SilentConsolidationProgress>): SilentConsolidationProgress {
  return {
    phase: 'RUNNING',
    total: 2,
    completed: 1,
    succeeded: 1,
    failed: 0,
    running: 1,
    remaining: 3,
    percent: 50,
    startedAt: STARTED_AT,
    ...overrides,
  }
}

function runtime(overrides?: Partial<V2ConsolidationRpcRuntime>): V2ConsolidationRpcRuntime {
  return {
    silentConsolidationStatus: overrides?.silentConsolidationStatus ?? (() => runningProgress()),
    startSilentConsolidation: overrides?.startSilentConsolidation ?? (() => runningProgress()),
  }
}

type MutationGate = <T>(operation: () => Promise<T>) => Promise<T>

function mutationGate(): MutationGate {
  return vi.fn(
    async <T>(operation: () => Promise<T>): Promise<T> => await operation(),
  ) as unknown as MutationGate
}

function handler(target: V2ConsolidationRpcRuntime | undefined, runMutation: MutationGate = mutationGate()) {
  return createV2ConsolidationRpcHandler(() => target, { runMutation })
}

describe('v2 consolidation RPC', () => {
  it('returns the parsed progress of a status poll and never takes the mutation gate', async () => {
    const runMutation = mutationGate()
    const response = await handler(runtime(), runMutation)(CONSOLIDATION_STATUS_ENDPOINT, { apiVersion: 1 }, new AbortController().signal)
    expect(response).toEqual({
      ok: true,
      value: { apiVersion: 1, ...runningProgress() },
    })
    expect(runMutation).not.toHaveBeenCalled()
  })

  it('starts a run through the mutation gate and returns the progress snapshot', async () => {
    const runMutation = mutationGate()
    const start = vi.fn(() => runningProgress({ phase: 'WAITING_QUIET', total: 4, quietRemainingMs: 120_000 }))
    const response = await handler(runtime({ startSilentConsolidation: start }), runMutation)(
      CONSOLIDATION_START_ENDPOINT,
      { apiVersion: 1 },
      new AbortController().signal,
    )
    expect(runMutation).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledOnce()
    expect(response).toMatchObject({
      ok: true,
      value: { apiVersion: 1, phase: 'WAITING_QUIET', total: 4, quietRemainingMs: 120_000 },
    })
  })

  it('rejects malformed payloads before touching the runtime', async () => {
    const status = vi.fn(() => runningProgress())
    const runMutation = mutationGate()
    const call = handler(runtime({ silentConsolidationStatus: status }), runMutation)
    for (const payload of [{}, { apiVersion: 2 }, { apiVersion: 1, extra: true }, null]) {
      const response = await call(CONSOLIDATION_STATUS_ENDPOINT, payload, new AbortController().signal)
      expect(response).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    }
    expect(status).not.toHaveBeenCalled()
    expect(runMutation).not.toHaveBeenCalled()
  })

  it('reports cancelled when the caller already aborted', async () => {
    const status = vi.fn(() => runningProgress())
    const abort = new AbortController()
    abort.abort()
    const response = await handler(runtime({ silentConsolidationStatus: status }))(CONSOLIDATION_STATUS_ENDPOINT, { apiVersion: 1 }, abort.signal)
    expect(response).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(status).not.toHaveBeenCalled()
  })

  it('reports V2_RUNTIME_UNAVAILABLE while the plugin is still restoring its runtime', async () => {
    const response = await handler(undefined)(CONSOLIDATION_START_ENDPOINT, { apiVersion: 1 }, new AbortController().signal)
    expect(response).toMatchObject({ ok: false, error: { code: 'V2_RUNTIME_UNAVAILABLE' } })
  })

  it('maps a throwing runtime to a stable error instead of leaking the exception', async () => {
    const response = await handler(runtime({ startSilentConsolidation: () => { throw new Error('store locked') } }))(
      CONSOLIDATION_START_ENDPOINT,
      { apiVersion: 1 },
      new AbortController().signal,
    )
    expect(response).toMatchObject({ ok: false, error: { code: 'CONSOLIDATION_UNAVAILABLE' } })
    expect(JSON.stringify(response)).not.toContain('store locked')
  })

  it('delegates unrelated endpoints to the fallback handler and rejects them without one', async () => {
    const fallback = vi.fn(async (endpoint: string) => ({ ok: true as const, value: { delegated: endpoint } }))
    const withFallback = createV2ConsolidationRpcHandler(() => runtime(), {
      runMutation: async <T,>(operation: () => Promise<T>) => operation(),
    }, fallback)
    await expect(withFallback('learning/status', { apiVersion: 1 }, new AbortController().signal)).resolves.toEqual({
      ok: true,
      value: { delegated: 'learning/status' },
    })
    expect(fallback).toHaveBeenCalledOnce()

    const withoutFallback = await handler(runtime())('learning/status', { apiVersion: 1 }, new AbortController().signal)
    expect(withoutFallback).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})
