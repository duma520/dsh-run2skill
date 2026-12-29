// @vitest-environment jsdom

import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SilentConsolidationSection,
  type ConsolidationCall,
} from '../src/client/run2skill-settings-page.js'

afterEach(() => {
  cleanup()
})

interface ProgressView {
  readonly phase: 'IDLE' | 'WAITING_QUIET' | 'RUNNING' | 'DONE'
  readonly total: number
  readonly completed: number
  readonly succeeded: number
  readonly failed: number
  readonly running: number
  readonly remaining: number
  readonly percent: number
  readonly quietRemainingMs?: number
  readonly lastError?: string
}

function progress(overrides?: Partial<ProgressView>): ProgressView {
  return {
    phase: 'IDLE',
    total: 0,
    completed: 0,
    succeeded: 0,
    failed: 0,
    running: 0,
    remaining: 0,
    percent: 100,
    ...overrides,
  }
}

function envelope(value: ProgressView) {
  return { ok: true, value: { apiVersion: 1, ...value } }
}

describe('SilentConsolidationSection', () => {
  it('shows remaining batches, starts a run, and reports live progress with an accessible progress bar', async () => {
    const running = progress({
      phase: 'RUNNING',
      total: 2,
      completed: 1,
      succeeded: 1,
      failed: 0,
      running: 1,
      remaining: 1,
      percent: 50,
    })
    let started = false
    const call = vi.fn<ConsolidationCall>(async (endpoint) => {
      if (endpoint === 'consolidation/status') {
        return envelope(started ? running : progress({ remaining: 2 }))
      }
      started = true
      return envelope(running)
    })
    render(createElement(SilentConsolidationSection, { active: true, call, pollMs: 5 }))

    expect(await screen.findByText(/有 2 个批次可以静默重试/)).toBeTruthy()
    const bar = screen.getByRole('progressbar', { name: '静默整理进度' })
    expect(bar.getAttribute('aria-valuenow')).toBe('100')

    const startButton = screen.getByRole('button', { name: '一键静默整理' })
    expect(startButton.hasAttribute('disabled')).toBe(false)
    fireEvent.click(startButton)

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('consolidation/start', { apiVersion: 1 }, expect.any(AbortSignal))
      expect(screen.getByText(/正在静默整理：已完成 1 \/ 2 批（成功 1，失败 0，进行中 1）/)).toBeTruthy()
    })
    expect(screen.getByRole('progressbar', { name: '静默整理进度' }).getAttribute('aria-valuenow')).toBe('50')
    const liveButton = screen.getByRole('button', { name: '整理进行中…' })
    expect(liveButton.hasAttribute('disabled')).toBe(true)
    // The live run keeps polling at pollMs; a second automatic status read must arrive without any click.
    const statusCallsAfterStart = call.mock.calls.filter(([endpoint]) => endpoint === 'consolidation/status').length
    expect(statusCallsAfterStart).toBeGreaterThanOrEqual(2)
  })

  it('keeps the button usable and explains the failure in plain Chinese when start is rejected', async () => {
    const call = vi.fn<ConsolidationCall>(async (endpoint) => {
      if (endpoint === 'consolidation/status') return envelope(progress({ remaining: 1 }))
      return { ok: false, error: { code: 'V2_RUNTIME_UNAVAILABLE', message: 'v2 runtime unavailable', details: {} } }
    })
    render(createElement(SilentConsolidationSection, { active: true, call }))

    const startButton = await screen.findByRole('button', { name: '一键静默整理' })
    fireEvent.click(startButton)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('没能启动一键静默整理')
    expect(alert.textContent).not.toMatch(/V2_RUNTIME_UNAVAILABLE|undefined|Error/)
    const retry = screen.getByRole('button', { name: '一键静默整理' })
    expect(retry.hasAttribute('disabled')).toBe(false)
  })

  it('shows the quiet countdown, disables start while live, and recovers from a failed status poll', async () => {
    let failStatus = true
    const call = vi.fn<ConsolidationCall>(async (endpoint) => {
      if (endpoint === 'consolidation/status') {
        if (failStatus) throw new Error('host restarting')
        return envelope(progress({
          phase: 'WAITING_QUIET',
          total: 3,
          remaining: 3,
          percent: 0,
          quietRemainingMs: 125_000,
        }))
      }
      return envelope(progress())
    })
    render(createElement(SilentConsolidationSection, { active: true, call, pollMs: 5 }))

    expect(await screen.findByText(/这次没读到静默整理进度/)).toBeTruthy()
    failStatus = false
    fireEvent.click(screen.getByRole('button', { name: '刷新静默整理状态' }))

    expect(await screen.findByText(/等所有会话静默后自动开始：约 3 分钟后/)).toBeTruthy()
    const liveButton = screen.getByRole('button', { name: '整理进行中…' })
    expect(liveButton.hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('progressbar', { name: '静默整理进度' }).getAttribute('aria-valuenow')).toBe('0')
  })

  it('does not load until the settings tab is active', async () => {
    const call = vi.fn<ConsolidationCall>(async () => envelope(progress()))
    const { rerender } = render(createElement(SilentConsolidationSection, { active: false, call }))
    await Promise.resolve()
    expect(call).not.toHaveBeenCalled()
    expect(screen.getByText('正在读取静默整理进度…')).toBeTruthy()

    rerender(createElement(SilentConsolidationSection, { active: true, call, pollMs: 5_000 }))
    await waitFor(() => { expect(call).toHaveBeenCalledWith('consolidation/status', { apiVersion: 1 }, expect.any(AbortSignal)) })
    expect(await screen.findByText('目前没有需要静默重试的批次。')).toBeTruthy()
  })
})
