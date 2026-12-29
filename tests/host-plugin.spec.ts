import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { apply, inject, name } from '../src/host/index.js'
import type { Run2skillRemoteService } from '../src/adapters/dsh-remote/service.js'
import type {
  DshSessionEvent,
  DshSessionHeader,
  DshSessionPersistencePort,
  SessionPersistencePort,
} from '../src/adapters/dsh-session/types.js'
import { createMemoryRun2skillV2Domain } from './support/memory-run2skill-v2-domain.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../src/domain/observe/signal-key.js'



function turnEvents(header: DshSessionHeader): DshSessionEvent[] {
  return [
    { type: 'turn/start', seq: 0, time: header.createdAt + 1, data: { turn: 0 } },
    {
      type: 'request/header', seq: 1, time: header.createdAt + 2,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
    },
    {
      type: 'user/message', seq: 2, time: header.createdAt + 3,
      data: { id: 'user-1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续完成任务。' }] },
    },
    {
      type: 'assistant/message', seq: 3, time: header.createdAt + 4,
      data: {
        turn: 0,
        message: {
          id: 'assistant-1', role: 'assistant', source: { kind: 'assistant' },
          content: [{ type: 'text', text: '任务已完成。' }],
        },
      },
    },
    { type: 'turn/end', seq: 4, time: header.createdAt + 5, data: { turn: 0, reason: { kind: 'completed' } } },
  ]
}

/**
 * 「语义检测优先次序」那个存储域的空替身。
 *
 * 一次激活会开两个域：v2 学习主库，以及这个只放一条 UI 偏好的小域。
 * 这些测试关心的是主库，所以给它一个永远空着的替身即可。
 */
function emptyRoutePreferenceDomain() {
  return {
    name: 'run2skill_route_preference_v1' as const,
    global: {
      get: () => ({ version: 1 as const, candidates: [] }),
      set: async () => {},
    },
    close: async () => {},
  }
}

function alpha2Persistence(legacy: SessionPersistencePort): DshSessionPersistencePort {  return {
    async list(options) {
      return await legacy.listSnapshots(options?.signal)
    },
    async open(sessionId, _access, options) {
      const snapshot = (await legacy.listSnapshots(options?.signal))
        .find(candidate => candidate.header.id === sessionId)
      if (snapshot === undefined) throw new Error('SESSION_NOT_FOUND')
      return {
        header: snapshot.header,
        async read(offset = 0, length, readOptions) {
          const loaded = await legacy.readFrom(sessionId, offset, readOptions?.signal)
          return {
            eventState: 'detached',
            events: length === undefined ? loaded.events : loaded.events.slice(0, length),
          }
        },
        async close() {},
      }
    },
  }
}

function services() {
  return {
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 16_384 } } },
      async *stream() { yield { type: 'finish' as const, reason: { kind: 'stop' } } },
    },
    skills: {
      async snapshot() { return { skills: [], complete: true } },
      async get() { return undefined },
    },
    agentPresets: {
      async acquireScope() { return { key: {}, async [Symbol.asyncDispose]() {} } },
    },
    fs: {},
    reflect: { provide() {} },
    emit() {},
  }
}

// `attachFileLog` resolves its file from `homedir()` at apply() time, so every
// `apply()` in this file used to append to the operator's real
// `~/.dsh/dsh-run2skill/logs/run2skill.log`. That polluted production logs with
// hundreds of lines from the fixtures below (`slow-recovery-session` alone reached
// 551) and made the real recovery timeline unreadable. Point HOME at a throwaway
// directory for the whole file: `resolveLogPaths()` only ever joins onto it.
const logScope = { home: '' }
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => logScope.home }
})
beforeAll(() => {
  logScope.home = mkdtempSync(join(tmpdir(), 'r2s-host-plugin-'))
})
afterAll(() => {
  if (logScope.home !== '') rmSync(logScope.home, { recursive: true, force: true })
})

describe('Host plugin v2 production cutover', () => {
  it('declares the live Agent and Session services required by the v2 quiescence fence', () => {
    expect(name).toBe('run2skill')
    expect(inject).toEqual([
      'agents',
      'sessions',
      'sessionPersistence',
      'storageDomain',
      'workspaceRegistry',
      'llm',
      'skills',
      'agentPresets',
      'fs',
    ])
  })

  it('registers ingress before fresh v2 activation and persists a later durable Turn without calling the model', async () => {
    const order: string[] = []
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.fn(async () => { order.push('domain-close') })
    domain.close = close
    const header: DshSessionHeader = { version: 1, id: 'session-1', createdAt: Date.now(), cwd: 'D:/workspace' }
    const events = turnEvents(header)
    let present = false
    let revision = 'rev-1'
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let remoteService: Run2skillRemoteService | undefined
    const stream = vi.fn(async function * () { yield { type: 'finish' as const, reason: { kind: 'stop' } } })
    const context = {
      ...services(),
      llm: { async resolveModelInfo() { return { context: { contextWindow: 16_384 } } }, stream },
      sessionPersistence: alpha2Persistence({
        async listSnapshots() {
          order.push('list-snapshots')
          return present ? [{ header, revision }] : []
        },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      // 一次激活会开两个存储域：v2 学习主库，以及「语义检测优先次序」那个小域。
      // 断言只关心主库只开一次，所以按 spec 名区分，别把两个域算成一个。
      storageDomain: {
        async open(spec: { readonly name: string }) {
          if (spec.name !== 'run2skill_v2') return emptyRoutePreferenceDomain()
          order.push('run2skill_v2-open')
          return domain
        },
      },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      reflect: {
        provide(name: string, service: unknown) {
          if (name === 'run2skillRemote') remoteService = service as Run2skillRemoteService
        },
      },
      on(event: string, listener: (...args: never[]) => unknown) {
        order.push(`listener:${event}`)
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
      },
    }

    const dispose = await apply(context, {})
    expect(order.indexOf('listener:session/event')).toBeLessThan(order.indexOf('run2skill_v2-open'))
    // v1.19.0 起 apply() 非阻塞返回：等 fresh activation 在空会话列表上提交完，
    // 再放后续事件进来，否则它们会被当成激活前历史。
    await vi.waitFor(() => expect(domain.global.get().migration.phase).toBe('COMMITTED'))
    present = true
    revision = 'rev-2'
    for (const event of events) eventListener?.({ header }, event)
    await vi.waitFor(() => expect(domain.turnObservations.size).toBe(1))
    expect(domain.sessionBatches.size).toBe(0)
    expect(stream).not.toHaveBeenCalled()
    await expect(remoteService?.query(
      { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
    ))
      .resolves.toMatchObject({ ok: true, value: { status: 'READY', capturedCount: 1 } })
    await expect(remoteService?.query({
      endpoint: 'recent-activity/list',
      payload: {
        apiVersion: 1,
        currentScope: { kind: 'WORKSPACE', generation: 1, workspaceId: 'workspace-1' },
      },
    }, new AbortController().signal))
      .resolves.toMatchObject({ ok: true, value: { items: [] } })
    await expect(remoteService?.query(
      { endpoint: 'purge/status', payload: { apiVersion: 1 } }, new AbortController().signal,
    ))
      .resolves.toMatchObject({ ok: true, value: { state: 'IDLE' } })
    expect(order.filter(item => item === 'run2skill_v2-open')).toHaveLength(1)

    await dispose()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not reinterpret durable history that predates fresh v2 activation', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const header: DshSessionHeader = { version: 1, id: 'old-session', createdAt: 1_725_000_000_000 }
    const events = turnEvents(header)
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [{ header, revision: 'rev-1' }] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      on() {},
    }

    const dispose = await apply(context, {})
    expect(domain.turnObservations.size).toBe(0)
    await vi.waitFor(() => expect(
      Object.values(domain.global.get().sessions)[0]?.observedThroughTurnEndSeq,
    ).toBe(4))
    await dispose()
  })

  it('durably prepares the batch window at step 1 before preserving the Agent waterfall decision', async () => {
    const domain = createMemoryRun2skillV2Domain()
    let preStep: ((payload: { agent: never; step: number; turn: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    let remoteService: Run2skillRemoteService | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      reflect: {
        provide(name: string, service: unknown) {
          if (name === 'run2skillRemote') remoteService = service as Run2skillRemoteService
        },
      },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    // runtime 异步发布：等到 observe-summary 报 READY 再走 pre-step 闸门。
    await vi.waitFor(async () => {
      const result = await remoteService?.query(
        { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
      )
      expect(result).toMatchObject({ ok: true, value: { status: 'READY' } })
    }, { timeout: 10_000, interval: 50 })
    const agent = {
      id: 'agent-session',
      ctx: { registry: { values: () => [] } },
      session: { header: { version: 1, id: 'agent-session', createdAt: 1_725_000_000_000 }, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => {
      domain.writeLog.push('next')
      return decision
    })
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: agent.session.header.id,
      sessionCreatedAt: agent.session.header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(undefined),
    })

    domain.writeLog.length = 0
    await expect(preStep?.({ agent: agent as never, step: 1, turn: 1 }, next)).resolves.toBe(decision)
    expect(domain.global.get().sessions[lifecycleKey]?.batchManifestBaseline).toMatchObject({
      afterTurnEndSeq: 0,
      complete: false,
    })
    expect(domain.writeLog.indexOf('global')).toBeGreaterThanOrEqual(0)
    expect(domain.writeLog.indexOf('global')).toBeLessThan(domain.writeLog.indexOf('next'))
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('captures the previous durable Turn before preparing the next Turn baseline', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const header: DshSessionHeader = {
      version: 1, id: 'agent-session', createdAt: 1_725_000_000_000, cwd: 'D:/workspace',
    }
    const events = turnEvents(header)
    let present = false
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let preStep: ((payload: { agent: never; step: number; turn: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    let remoteService: Run2skillRemoteService | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return present ? [{ header, revision: 'jsonl:4' }] : [] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      connection: { rpc: { handle() { return async () => undefined } } },
      reflect: {
        provide(name: string, service: unknown) {
          if (name === 'run2skillRemote') remoteService = service as Run2skillRemoteService
        },
      },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    // 先等 runtime 就绪（此时 present 仍为 false，没有历史需要恢复），再放历史进门。
    await vi.waitFor(async () => {
      const result = await remoteService?.query(
        { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
      )
      expect(result).toMatchObject({ ok: true, value: { status: 'READY' } })
    }, { timeout: 10_000, interval: 50 })
    const agent = {
      id: header.id,
      ctx: { registry: { values: () => [] } },
      session: { header, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: header.id,
      sessionCreatedAt: header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
    })

    present = true
    for (const item of events) eventListener?.({ header }, item)
    await expect(preStep?.({ agent: agent as never, step: 1, turn: 1 }, next)).resolves.toBe(decision)

    await vi.waitFor(() => expect(domain.turnObservations.size).toBe(1))
    expect(domain.global.get().sessions[lifecycleKey]).toMatchObject({
      observedThroughTurnEndSeq: 4,
      batchManifestBaseline: { afterTurnEndSeq: 0, complete: false },
    })
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('captures a fresh baseline for each Turn of the same Agent', async () => {
    // 一个 Agent 会跨越多个 Turn：同一个 agentId 在每个新 Turn 都从 step 1 重新进入
    // pre-step。曾经按 Agent 用 WeakSet 去重，于是每个进程里只有第一个 Turn 能抓基线，
    // 之后的 Turn 一律因为观测游标已越过窗口起点而 complete=false —— 全库 530 个批次
    // 只有 5 个拿到完整基线。闸门必须按 Turn 去重。
    //
    // 判据用「有没有写入过 batchManifestBaseline」，而不是「有没有写过 global」：
    // 观测提交也会写 global，用后者会把每一轮都判成功（这正是我第一版写错的地方）。
    const domain = createMemoryRun2skillV2Domain()
    const baselineWrites: string[] = []
    const originalSet = domain.global.set.bind(domain.global)
    domain.global.set = async (value) => {
      for (const [key, cursor] of Object.entries(value.sessions)) {
        if (cursor.batchManifestBaseline !== undefined) baselineWrites.push(key)
      }
      return await originalSet(value)
    }
    const header: DshSessionHeader = {
      version: 1, id: 'agent-session', createdAt: 1_725_000_000_000, cwd: 'D:/workspace',
    }
    let present = false
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let preStep: ((payload: { agent: never; step: number; turn: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return present ? [{ header, revision: 'jsonl:4' }] : [] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: turnEvents(header).filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    present = true
    for (const event of turnEvents(header)) eventListener?.({ header }, event)
    const agent = {
      id: header.id,
      ctx: { registry: { values: () => [] } },
      session: { header, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: header.id,
      sessionCreatedAt: header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
    })

    // v1.19.0 起 apply() 在 runtime 就绪前就返回，前几天 Turn 会被 NO_RUNTIME 或
    // CAPTURE_NOT_CAUGHT_UP 挡住 —— 生产环境正是靠 step 递增重试才等到它的。
    // runtime 是异步发布的，apply() 返回时它通常还不存在。轮询到它出现为止 ——
    // 真实环境里也是靠 step 递增重试才等到那一刻的。
    await vi.waitFor(async () => {
      await preStep?.({ agent: agent as never, step: 1, turn: 1 }, next)
      expect(baselineWrites.length).toBeGreaterThan(0)
    }, { timeout: 5_000, interval: 50 })
    expect(baselineWrites[0]).toBe(lifecycleKey)

    // 同一 Turn 的后续步骤不得重复抓取。
    baselineWrites.length = 0
    await preStep?.({ agent: agent as never, step: 9, turn: 1 }, next)
    expect(baselineWrites).toHaveLength(0)

    // 把游标摆成「上一批已冻结」：窗口起点从 0 推到 9，旧基线不再描述这个回合之前的状态。
    // 这一步是必须的 —— 窗口起点不变时 prepareSessionWindow 会正当地复用旧基线而不写库，
    // 测到的就不是去重逻辑本身了。
    // 与生产一致：批次冻结时 removeBaseline + 检测游标追平（见 #freezeOne）。只推游标
    // 不摘基线会造出 afterTurnEndSeq=4 而 detected=9 的非法组合，prepareSessionWindow
    // 会以 schema 拒稿收场 —— 我第一版就是这么写错的。
    const snapshot = domain.global.get()
    const cursor = snapshot.sessions[lifecycleKey]!
    const { batchManifestBaseline: _stale, ...withoutBaseline } = cursor
    await originalSet({
      ...snapshot,
      sessions: {
        ...snapshot.sessions,
        [lifecycleKey]: { ...withoutBaseline, observedThroughTurnEndSeq: 9, detectedThroughTurnEndSeq: 9 },
      },
    })

    // 换到下一个 Turn 就必须重新抓。按 Agent 去重的旧代码会在这里整段跳过。
    baselineWrites.length = 0
    let secondTurnPrepared = false
    for (let step = 1; step <= 8 && !secondTurnPrepared; step += 1) {
      await preStep?.({ agent: agent as never, step, turn: 2 }, next)
      secondTurnPrepared = baselineWrites.length > 0
    }
    expect(secondTurnPrepared).toBe(true)

    await dispose()
  })

  it('keeps trying past the ninth step of a Turn instead of closing the gate on a step count', async () => {
    // 恢复流程本机实测 3~13 分钟（factory open 2~4 分钟 + gap 扫描 4~9 分钟），而长
    // 回合不到一分钟就能走完八步。闸门一旦按步数收敛，恢复比步数慢时闸门就永久关闭：
    // 会话继续累积 Turn 观测，却再也拿不到基线。
    //
    // 这里把 runtime 的发布扣住，前 12 步必然遇到 NO_RUNTIME —— 与真实环境里
    // 「恢复还没跑完，step 已经过了 8」完全同形。放开之后再试第 13 步：
    // 按步数收敛的旧实现到这一步已经彻底放弃，按时间收敛的实现仍会尝试并成功。
    const domain = createMemoryRun2skillV2Domain()
    const baselineWrites: string[] = []
    const originalSet = domain.global.set.bind(domain.global)
    domain.global.set = async (value) => {
      for (const [key, cursor] of Object.entries(value.sessions)) {
        if (cursor.batchManifestBaseline !== undefined) baselineWrites.push(key)
      }
      return await originalSet(value)
    }
    const header: DshSessionHeader = {
      version: 1, id: 'long-turn-session', createdAt: 1_725_000_000_000, cwd: 'D:/workspace',
    }
    let present = false
    let releaseOpen: () => void = () => {}
    const openGate = new Promise<void>((resolve) => { releaseOpen = resolve })
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let preStep: ((payload: { agent: never; step: number; turn: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return present ? [{ header, revision: 'jsonl:4' }] : [] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: turnEvents(header).filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          if (spec.name === 'run2skill_v2') { await openGate; return domain }
          return emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    present = true
    for (const event of turnEvents(header)) eventListener?.({ header }, event)
    const agent = { id: header.id, ctx: { registry: { values: () => [] } }, session: { header, events: [] } }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)

    // 前 12 步：runtime 还没发布，闸门必然 NO_RUNTIME。这与生产里「恢复没跑完，
    // step 已经过 8」同形，只是更快。
    for (let step = 1; step <= 12; step += 1) {
      await preStep?.({ agent: agent as never, step, turn: 1 }, next)
    }
    expect(baselineWrites).toHaveLength(0)

    // 放开 runtime，再试第 13 步。按步数收敛的旧闸门到这一步已经永久放弃。
    releaseOpen()
    let prepared = false
    for (let step = 13; step <= 30 && !prepared; step += 1) {
      await preStep?.({ agent: agent as never, step, turn: 1 }, next)
      prepared = baselineWrites.length > 0
      if (!prepared) await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
    }
    expect(prepared).toBe(true)

    await dispose()
  })

  it('does not spend the baseline window on recovery that produced no capture', async () => {
    // 本机实测恢复最长 137 分钟（factory open 2~4 分钟 + 历史回放 80 分钟），而闸门窗口
    // 只有 15 分钟。窗口若从「第一次 pre-step」起算，恢复结束时窗口早已关闭 —— 541 个
    // 批次只落下 8 个完整基线就是这么来的。窗口必须从「capture 第一次可用」起算。
    //
    // 这里不真等 15 分钟：把 Date.now 垫高即可，恢复内部用的仍是真实定时器。
    const realNow = Date.now.bind(Date)
    let clockOffset = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset)
    try {
      const domain = createMemoryRun2skillV2Domain()
      const baselineWrites: string[] = []
      const originalSet = domain.global.set.bind(domain.global)
      domain.global.set = async (value) => {
        for (const [key, cursor] of Object.entries(value.sessions)) {
          if (cursor.batchManifestBaseline !== undefined) baselineWrites.push(key)
        }
        return await originalSet(value)
      }
      const header: DshSessionHeader = {
        version: 1, id: 'slow-recovery-session', createdAt: 1_725_000_000_000, cwd: 'D:/workspace',
      }
      let present = false
      let releaseOpen: () => void = () => {}
      const openGate = new Promise<void>((resolve) => { releaseOpen = resolve })
      let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
      let preStep: ((payload: { agent: never; step: number; turn: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
      const context = {
        ...services(),
        sessionPersistence: alpha2Persistence({
          async listSnapshots() { return present ? [{ header, revision: 'jsonl:4' }] : [] },
          async readFrom(_id: string, fromSeq: number) {
            return { meta: header, events: turnEvents(header).filter(event => event.seq >= fromSeq) }
          },
        }),
        storageDomain: {
          async open(spec: { readonly name: string }) {
            if (spec.name === 'run2skill_v2') { await openGate; return domain }
            return emptyRoutePreferenceDomain()
          },
        },
        workspaceRegistry: {
          async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
          get() { return { id: 'workspace-1', path: 'D:/workspace' } },
        },
        connection: { rpc: { handle() { return async () => undefined } } },
        on(event: string, listener: (...args: never[]) => unknown) {
          if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
          if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
        },
      }
      const dispose = await apply(context, {})
      present = true
      for (const event of turnEvents(header)) eventListener?.({ header }, event)
      const agent = { id: header.id, ctx: { registry: { values: () => [] } }, session: { header, events: [] } }
      const decision = { kind: 'enter', messages: [] }
      const next = vi.fn(async () => decision)

      // 恢复中：runtime 还没发布，闸门只能 NO_RUNTIME。
      for (let step = 1; step <= 12; step += 1) {
        await preStep?.({ agent: agent as never, step, turn: 1 }, next)
      }
      expect(baselineWrites).toHaveLength(0)

      // 恢复比整个窗口还慢。按「从第一次尝试起算」的实现，闸门从此永久关闭。
      clockOffset += 16 * 60_000
      await preStep?.({ agent: agent as never, step: 13, turn: 1 }, next)
      expect(baselineWrites).toHaveLength(0)

      // 恢复完成后闸门必须仍然可用，窗口从这一刻起算。
      releaseOpen()
      let prepared = false
      for (let step = 14; step <= 40 && !prepared; step += 1) {
        await preStep?.({ agent: agent as never, step, turn: 1 }, next)
        prepared = baselineWrites.length > 0
        if (!prepared) await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
      }
      expect(prepared).toBe(true)

      // The window is per Turn. Turn 2 starts two hours later (the scheduled reminder
      // cadence) and must be able to capture its own baseline, otherwise only the Turn
      // right after a restart ever gets one — which is precisely the split the durable
      // store shows: every complete baseline sits on a detector-NONE Turn, and every Turn
      // that produced intents has an incomplete baseline.
      clockOffset += 2 * 60 * 60_000
      const writesBeforeTurn2 = baselineWrites.length
      let preparedTurn2 = false
      for (let step = 1; step <= 40 && !preparedTurn2; step += 1) {
        await preStep?.({ agent: agent as never, step, turn: 2 }, next)
        preparedTurn2 = baselineWrites.length > writesBeforeTurn2
        if (!preparedTurn2) await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
      }
      expect(preparedTurn2).toBe(true)

      await dispose()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('contains invalid Agent scope identity without blocking the pre-step waterfall', async () => {
    const domain = createMemoryRun2skillV2Domain()
    let preStep: ((payload: { agent: never; step: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    const agent = {
      id: 'agent-session',
      ctx: { registry: { values: () => [] } },
      session: { header: { version: 1, id: 'different-session', createdAt: 1_725_000_000_000 }, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)

    await expect(preStep?.({ agent: agent as never, step: 1 }, next)).resolves.toBe(decision)
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('closes the v2 runtime during plugin disposal', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.fn(async () => undefined)
    domain.close = close
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: {
        async open(spec: { readonly name: string }) {
          return spec.name === 'run2skill_v2' ? domain : emptyRoutePreferenceDomain()
        },
      },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      on() {},
    }
    const dispose = await apply(context, {})

    await expect(dispose()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledOnce()
  })
})
