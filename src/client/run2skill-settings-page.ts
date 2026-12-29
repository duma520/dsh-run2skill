import type { RetrievalSettings } from '../domain/retrieval/settings.js'
import {
  Fragment,
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type RefObject,
} from 'react'
import { z } from 'zod'
import {
  Button,
  DisclosureRow,
  IconRefreshOutlineMedium,
  IconSettingsOutlineMedium,
  IconSparkleMedium,
  IconTrashOutlineMedium,
  IconWarningOutlineMedium,
  Input,
  Modal,
  Pill,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TypertClientRemote, TypertDisposer } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { createRun2skillRemoteCaller } from '../adapters/dsh-remote/client.js'
import {
  RetrievalSettingsController,
  RetrievalSettingsSection,
  type ClientSettingsScope,
} from './retrieval-settings.js'
import {
  DetectionRouteSection,
  type DetectionRoutesCall,
  type ModelCatalogCall,
  type SaveDetectionRoutesCall,
} from './detection-route-settings.js'
import {
  ProposalInboxController,
  describeProposalOutcome,
  describePersistenceScope,
  describeProposalKind,
  describeProposalListItem,
  describeProposalScope,
  type ProposalListItem,
  type ProposalMutationFeedback,
  type ProposalReviewCall,
  type ProposalScopeAccess,
} from './proposal-inbox.js'
import { ProposalDetailView } from './proposal-inbox-view.js'
import { focusableSelector, trapDialogTab } from './dialog-focus.js'
import { PurgeSettingsController, PurgeSettingsSection, type PurgeCall } from './purge-settings.js'
import css from './run2skill-settings-page.module.css'
import { acquireRun2skillStyle } from './style-lifecycle.js'
import { installRun2skillPanel } from './sidebar-panel.js'

export interface AttentionAction {
  readonly actionKey: string
  readonly subjectId?: string
  readonly kind?: string
  readonly scope?: 'PROJECT' | 'USER'
  readonly reasonCode?: string
  readonly availableActions?: readonly string[]
  readonly proposalRef?: {
    readonly proposalId: string
    readonly revision: number
    readonly digest: string
  }
}

export interface AttentionProjection {
  readonly apiVersion: 1
  readonly userCompleteness: 'KNOWN' | 'UNKNOWN'
  readonly projectCompleteness: 'KNOWN' | 'UNKNOWN' | 'UNAVAILABLE'
  readonly actions: readonly AttentionAction[]
  readonly runtimeCompleteness: 'KNOWN' | 'UNKNOWN'
  readonly runtimeWarnings: readonly {
    readonly noticeKey: string
    readonly message?: string
  }[]
  /** Present when the host could compare the loaded build against the one on disk. */
  readonly generation?: {
    readonly version: string
    readonly codeGeneration: string
    readonly diskGeneration: string
    readonly restartRequired: boolean
    readonly message: string
  }
}

export type AttentionCall = (
  payload: {
    readonly apiVersion: 1
    readonly currentScope:
      | { readonly kind: 'USER_ONLY'; readonly generation: number }
      | { readonly kind: 'WORKSPACE'; readonly generation: number; readonly workspaceId: string }
    readonly sessionId?: string
  },
  signal: AbortSignal,
) => Promise<unknown>

export type RecentSkillActivityCall = (
  payload: {
    readonly apiVersion: 1
    readonly currentScope:
      | { readonly kind: 'USER_ONLY'; readonly generation: number }
      | { readonly kind: 'WORKSPACE'; readonly generation: number; readonly workspaceId: string }
    readonly expectedVisibilityRevision?: string
  },
  signal: AbortSignal,
) => Promise<unknown>

export type RecallTelemetryCall = (
  payload: {
    readonly apiVersion: 1
    readonly currentScope:
      | { readonly kind: 'USER_ONLY'; readonly generation: number }
      | { readonly kind: 'WORKSPACE'; readonly generation: number; readonly workspaceId: string }
    readonly expectedVisibilityRevision?: string
  },
  signal: AbortSignal,
) => Promise<unknown>

export type LearningStatusCall = (
  endpoint: 'learning/status' | 'learning/request',
  payload: {
    readonly apiVersion: 1
    readonly currentScope:
      | { readonly kind: 'USER_ONLY'; readonly generation: number }
      | { readonly kind: 'WORKSPACE'; readonly generation: number; readonly workspaceId: string }
    readonly sessionId: string
  },
  signal: AbortSignal,
) => Promise<unknown>

export type ConsolidationCall = (
  endpoint: 'consolidation/status' | 'consolidation/start',
  payload: { readonly apiVersion: 1 },
  signal: AbortSignal,
) => Promise<unknown>

const consolidationProgressSchema = z.object({
  phase: z.enum(['IDLE', 'WAITING_QUIET', 'RUNNING', 'DONE']),
  total: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  percent: z.number().int().min(0).max(100),
  quietRemainingMs: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
}).strict()

const consolidationResultSchema = z.object({
  ok: z.literal(true),
  value: consolidationProgressSchema.extend({ apiVersion: z.literal(1) }),
}).strict()

type ConsolidationProgressView = z.infer<typeof consolidationResultSchema>['value']

function describeConsolidationProgress(value: ConsolidationProgressView): string {
  if (value.phase === 'IDLE') {
    return value.remaining > 0
      ? `有 ${value.remaining} 个批次可以静默重试。点右侧「一键静默整理」：会先等所有会话都静默约 30 分钟再开始，期间在任意会话发消息会重新计时。`
      : '目前没有需要静默重试的批次。'
  }
  if (value.phase === 'WAITING_QUIET') {
    const minutes = Math.max(1, Math.ceil((value.quietRemainingMs ?? 0) / 60_000))
    return `等所有会话静默后自动开始：约 ${minutes} 分钟后。期间在任意会话发消息会重新计时。`
  }
  if (value.phase === 'RUNNING') {
    const running = value.running > 0 ? `，进行中 ${value.running}` : ''
    return `正在静默整理：已完成 ${value.completed} / ${value.total} 批（成功 ${value.succeeded}，失败 ${value.failed}${running}）。`
  }
  if (value.total === 0) return '没有需要静默重试的批次。'
  const base = `本轮结束：成功 ${value.succeeded} 批，失败 ${value.failed} 批。`
  return value.remaining > 0
    ? `${base}还有 ${value.remaining} 批未完成，可再点一次「一键静默整理」。`
    : `${base}待重试批次已全部处理完。`
}

/**
 * 一键静默整理：只关心全局队列，与会话/工作区无关。等待静默期间和整理
 * 过程中每 `pollMs` 刷新一次进度条；空转时降频到 15 秒。
 */
export function SilentConsolidationSection(props: {
  readonly active: boolean
  readonly call: ConsolidationCall
  readonly pollMs?: number
}): ReactElement {
  const [state, setState] = useState<
    | { readonly phase: 'LOADING' }
    | { readonly phase: 'ERROR' }
    | { readonly phase: 'READY'; readonly value: ConsolidationProgressView }
  >({ phase: 'LOADING' })
  const [refreshGeneration, setRefreshGeneration] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const pending = useRef(false)
  useEffect(() => {
    if (!props.active) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      let delay = 15_000
      try {
        const parsed = consolidationResultSchema.safeParse(
          await props.call('consolidation/status', { apiVersion: 1 }, abort.signal),
        )
        if (abort.signal.aborted) return
        if (parsed.success) {
          setState({ phase: 'READY', value: parsed.data.value })
          const live = parsed.data.value.phase === 'WAITING_QUIET' || parsed.data.value.phase === 'RUNNING'
          delay = live ? (props.pollMs ?? 1_000) : 15_000
        } else {
          setState({ phase: 'ERROR' })
        }
      } catch {
        if (abort.signal.aborted) return
        setState({ phase: 'ERROR' })
      }
      timer = setTimeout(() => { void refresh() }, delay)
    }
    void refresh()
    return () => {
      abort.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [props.active, props.call, props.pollMs, refreshGeneration])
  const start = () => {
    if (!props.active || pending.current || submitting) return
    if (state.phase === 'READY' && (state.value.phase === 'WAITING_QUIET' || state.value.phase === 'RUNNING')) return
    pending.current = true
    setSubmitting(true)
    setActionError(undefined)
    const abort = new AbortController()
    void (async () => {
      try {
        const parsed = consolidationResultSchema.safeParse(
          await props.call('consolidation/start', { apiVersion: 1 }, abort.signal),
        )
        if (!parsed.success) throw new Error('CONSOLIDATION_START_UNAVAILABLE')
        setState({ phase: 'READY', value: parsed.data.value })
        setRefreshGeneration(value => value + 1)
      } catch {
        setActionError('没能启动一键静默整理：插件可能刚重启还在恢复，或后端一时没响应。稍后再点一次；一直不行就重启 DSH。')
      } finally {
        pending.current = false
        setSubmitting(false)
      }
    })()
  }
  const value = state.phase === 'READY' ? state.value : undefined
  const live = value?.phase === 'WAITING_QUIET' || value?.phase === 'RUNNING'
  const percent = value?.percent ?? 0
  const statusText = state.phase === 'LOADING'
    ? '正在读取静默整理进度…'
    : state.phase === 'ERROR'
      ? '这次没读到静默整理进度：可能是插件刚重启、还在恢复历史记录，或后端一时没响应。点右边的刷新按钮重试一次；一直不行就重启 DSH。'
      : describeConsolidationProgress(value!)
  const detailText = value?.phase === 'DONE' && value.lastError !== undefined
    ? `最后一处错误：${value.lastError}。只重试可重试的失败批次；路由不可用的历史批次不参与。`
    : '只重试可重试的失败批次；路由不可用的历史批次不参与。每批独立提交，中途断开后再点一次会接着处理没完成的。'
  return createElement('div', { className: css.sectionBody },
    createElement('div', { className: css.learningStatusRow },
      createElement('p', {
        role: state.phase === 'ERROR' ? 'alert' : 'status',
        'aria-live': 'polite',
        className: css.status,
      }, statusText),
      createElement('div', { className: css.actions },
        createElement(Button, {
          variant: 'primary',
          disabled: !props.active || submitting || value === undefined || live,
          onClick: start,
        }, submitting ? '正在启动…' : live ? '整理进行中…' : '一键静默整理'),
        createElement(Button, {
          variant: 'outline',
          'aria-label': '刷新静默整理状态',
          disabled: !props.active || submitting,
          onClick: () => { setState({ phase: 'LOADING' }); setRefreshGeneration(v => v + 1) },
        }, createElement(IconRefreshOutlineMedium)),
      ),
    ),
    createElement('div', {
      className: css.progressBar,
      role: 'progressbar',
      'aria-label': '静默整理进度',
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      'aria-valuenow': percent,
    }, createElement('div', { className: css.progressFill, style: { width: `${percent}%` } })),
    createElement('p', { className: css.progressDetail }, detailText),
    actionError === undefined ? null : createElement('p', { role: 'alert', className: css.status }, actionError),
  )
}

const learningStatusResultSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    apiVersion: z.literal(1),
    state: z.enum(['EMPTY', 'UNSCOPED', 'RECORDED', 'PROCESSING', 'CHECKING', 'COVERED', 'NEEDS_ATTENTION']),
    canRequest: z.boolean(),
  }).strict(),
}).strict()

const learningRequestResultSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    apiVersion: z.literal(1),
    changed: z.boolean(),
    disposition: z.enum(['EMPTY', 'PROCESSING', 'QUEUED']),
  }).strict(),
}).strict()

const learningStatusCopy = {
  EMPTY: '当前没有可整理的经验。',
  UNSCOPED: '这个会话不在当前项目里（可能是刚新建还没选工作区，或它的目录不在项目范围内），这里没有可整理的内容。',
  RECORDED: '已记下，待本次会话结束后整理。',
  PROCESSING: '正在整理本次经验…',
  CHECKING: '正在检查已有 Skill…',
  COVERED: '已有 Skill 已覆盖这次经验。',
  NEEDS_ATTENTION: '整理结果需要你处理。',
} as const

export function LearningStatusSection(props: {
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly scopeGeneration?: number
  readonly active: boolean
  readonly call: LearningStatusCall
  readonly pollMs?: number
}): ReactElement {
  const [state, setState] = useState<
    | { readonly phase: 'LOADING' }
    | { readonly phase: 'ERROR' }
    | { readonly phase: 'READY'; readonly value: z.infer<typeof learningStatusResultSchema>['value'] }
  >({ phase: 'LOADING' })
  const [refreshGeneration, setRefreshGeneration] = useState(0)
  const requestPending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  useEffect(() => {
    if (!props.active || props.sessionId === undefined) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      try {
        const parsed = learningStatusResultSchema.safeParse(await props.call('learning/status', {
          apiVersion: 1,
          currentScope: currentScope(props.workspaceId, props.scopeGeneration ?? 1),
          sessionId: props.sessionId!,
        }, abort.signal))
        if (!abort.signal.aborted) setState(parsed.success ? { phase: 'READY', value: parsed.data.value } : { phase: 'ERROR' })
      } catch {
        if (!abort.signal.aborted) setState({ phase: 'ERROR' })
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => { void refresh() }, props.pollMs ?? 5_000)
      }
    }
    void refresh()
    return () => {
      abort.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [props.active, props.call, props.pollMs, props.scopeGeneration, props.sessionId, props.workspaceId, refreshGeneration])
  const request = () => {
    if (!props.active || requestPending.current || state.phase !== 'READY' || !state.value.canRequest || props.sessionId === undefined) return
    requestPending.current = true
    setSubmitting(true)
    const abort = new AbortController()
    void (async () => {
      try {
        const result = learningRequestResultSchema.safeParse(await props.call('learning/request', {
          apiVersion: 1,
          currentScope: currentScope(props.workspaceId, props.scopeGeneration ?? 1),
          sessionId: props.sessionId!,
        }, abort.signal))
        if (!result.success) throw new Error('LEARNING_REQUEST_UNAVAILABLE')
        setState({
          phase: 'READY',
          value: {
            apiVersion: 1,
            state: result.data.value.disposition === 'PROCESSING'
              ? 'PROCESSING'
              : result.data.value.disposition === 'QUEUED'
                ? 'RECORDED'
                : 'EMPTY',
            canRequest: false,
          },
        })
        setRefreshGeneration(value => value + 1)
      } catch {
        setState({ phase: 'ERROR' })
      } finally {
        requestPending.current = false
        setSubmitting(false)
      }
    })()
  }
  const disabled = !props.active || state.phase !== 'READY' || !state.value.canRequest || submitting
  const statusText = props.sessionId === undefined
    ? '请先在左边的会话列表里打开一个会话，这里才有内容可整理。'
    : state.phase === 'LOADING'
      ? '正在读取整理状态…'
      : state.phase === 'ERROR'
        ? '这次没读到整理状态：可能是插件刚重启、还在恢复历史记录，或后端一时没响应。'
          + '点右边的刷新按钮重试一次；一直不行就重启 DSH。'
        : learningStatusCopy[state.value.state]
  return createElement('div', { className: css.sectionBody },
    createElement('div', { className: css.learningStatusRow },
      createElement('p', { role: state.phase === 'ERROR' ? 'alert' : 'status', 'aria-live': 'polite', className: css.status },
        statusText,
      ),
      createElement('div', { className: css.actions },
        createElement(Button, {
          variant: 'primary',
          disabled,
          onClick: request,
        }, submitting ? '正在提交…' : '立即整理本次经验'),
        createElement(Button, {
          variant: 'outline',
          'aria-label': '刷新整理状态',
          disabled: !props.active || props.sessionId === undefined || submitting,
          onClick: () => { setState({ phase: 'LOADING' }); setRefreshGeneration(value => value + 1) },
        }, createElement(IconRefreshOutlineMedium)),
      ),
    ),
  )
}

const recentSkillActivityResultSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    apiVersion: z.literal(1),
    visibilityRevision: z.string().regex(/^visibility_[a-f0-9]{64}$/),
    items: z.array(z.object({
      activityId: z.string().regex(/^activity_[a-f0-9]{64}$/),
      skillName: z.string().min(1).max(128),
      operation: z.enum(['CREATED', 'UPDATED']),
      scope: z.enum(['PROJECT', 'USER']),
      occurredAt: z.string().datetime({ offset: true }),
    }).strict()).max(256),
  }).strict(),
}).strict()

const recentSkillActivityVisibilityStaleSchema = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal('visibility-stale') }).passthrough(),
}).passthrough()

const RECENT_SKILL_ACTIVITY_VISIBILITY_POLL_MS = 2_000

function waitForActivityVisibilityPoll(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      globalThis.clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = globalThis.setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
  })
}

type RecentSkillActivity = z.infer<typeof recentSkillActivityResultSchema>['value']['items'][number]

function formatActivityTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value))
}

function usefulActivityScope(
  items: readonly RecentSkillActivity[],
  selected: RecentSkillActivity,
): boolean {
  return items.some(item => item.skillName === selected.skillName && item.scope !== selected.scope)
}

export function RecentSkillActivitySection(props: {
  readonly workspaceId?: string
  readonly call: RecentSkillActivityCall
  readonly active: boolean
  readonly scopeGeneration: number
  readonly hostDataEpoch?: number
  readonly visibilityPollMs?: number
}): ReactElement {
  const scopeIdentity = JSON.stringify([
    props.workspaceId ?? null,
    props.scopeGeneration,
    props.hostDataEpoch ?? 0,
  ])
  const [state, setState] = useState<{
    readonly phase: 'IDLE' | 'LOADING' | 'READY' | 'ERROR'
    readonly items: readonly RecentSkillActivity[]
    readonly scopeIdentity?: string
  }>({ phase: 'IDLE', items: [] })
  const visibleState = state.scopeIdentity === scopeIdentity ? state : { phase: 'IDLE' as const, items: [] }
  useEffect(() => {
    if (!props.active) return
    const abort = new AbortController()
    setState({ phase: 'LOADING', items: [], scopeIdentity })
    void (async () => {
      const readStable = async () => {
        let expectedVisibilityRevision: string | undefined
        let confirmedReads = 0
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const result = await props.call({
            apiVersion: 1,
            currentScope: currentScope(props.workspaceId, props.scopeGeneration),
            ...(expectedVisibilityRevision === undefined ? {} : { expectedVisibilityRevision }),
          }, abort.signal)
          if (abort.signal.aborted) return undefined
          if (recentSkillActivityVisibilityStaleSchema.safeParse(result).success) {
            expectedVisibilityRevision = undefined
            confirmedReads = 0
            continue
          }
          const parsed = recentSkillActivityResultSchema.safeParse(result)
          if (!parsed.success) throw new Error('RECENT_ACTIVITY_UNAVAILABLE')
          if (parsed.data.value.visibilityRevision === expectedVisibilityRevision) {
            confirmedReads += 1
            if (confirmedReads >= 2) return parsed.data.value
          } else {
            expectedVisibilityRevision = parsed.data.value.visibilityRevision
            confirmedReads = 0
          }
        }
        throw new Error('RECENT_ACTIVITY_VISIBILITY_UNSTABLE')
      }
      let current = await readStable()
      if (current === undefined || abort.signal.aborted) return
      setState({ phase: 'READY', items: current.items, scopeIdentity })
      while (!abort.signal.aborted) {
        await waitForActivityVisibilityPoll(
          abort.signal,
          props.visibilityPollMs ?? RECENT_SKILL_ACTIVITY_VISIBILITY_POLL_MS,
        )
        if (abort.signal.aborted) return
        const result = await props.call({
          apiVersion: 1,
          currentScope: currentScope(props.workspaceId, props.scopeGeneration),
          expectedVisibilityRevision: current.visibilityRevision,
        }, abort.signal)
        if (abort.signal.aborted) return
        const parsed = recentSkillActivityResultSchema.safeParse(result)
        if (
          recentSkillActivityVisibilityStaleSchema.safeParse(result).success
          || !parsed.success
          || parsed.data.value.visibilityRevision !== current.visibilityRevision
        ) {
          setState({ phase: 'LOADING', items: [], scopeIdentity })
          current = await readStable()
          if (current === undefined || abort.signal.aborted) return
        } else {
          current = parsed.data.value
        }
        setState({ phase: 'READY', items: current.items, scopeIdentity })
      }
    })().catch(() => {
      if (!abort.signal.aborted) setState({ phase: 'ERROR', items: [], scopeIdentity })
    })
    return () => { abort.abort() }
  }, [
    props.active,
    props.call,
    props.hostDataEpoch,
    props.scopeGeneration,
    props.visibilityPollMs,
    props.workspaceId,
    scopeIdentity,
  ])
  return createElement('div', { className: css.sectionBody },
    visibleState.phase === 'LOADING' ? createElement('p', { role: 'status' }, '正在读取最近活动…') : null,
    visibleState.phase === 'ERROR' ? createElement('p', { role: 'alert' }, '最近活动暂不可用。') : null,
    visibleState.phase === 'READY' && visibleState.items.length === 0
      ? createElement('p', null, '最近 7 天没有成功沉淀的 Skill。')
      : null,
    visibleState.items.length === 0 ? null : createElement('ul', { className: css.activityList },
      ...visibleState.items.map(item => createElement('li', { className: css.activityItem, key: item.activityId },
        createElement('div', { className: css.activitySummary },
          createElement('strong', null, item.skillName),
          createElement(Pill, null, item.operation === 'CREATED' ? '新建技能' : '更新技能'),
          usefulActivityScope(visibleState.items, item)
            ? createElement(Pill, null, describePersistenceScope(item.scope))
            : null,
        ),
        createElement('time', { dateTime: item.occurredAt, className: css.muted }, formatActivityTime(item.occurredAt)),
      )),
    ),
  )
}

const recallTelemetryResultSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    apiVersion: z.literal(1),
    visibilityRevision: z.string().regex(/^visibility_[a-f0-9]{64}$/),
    windowDays: z.literal(30),
    items: z.array(z.object({
      skillName: z.string().min(1).max(128),
      scope: z.enum(['PROJECT', 'USER', 'UNKNOWN']),
      recallCount: z.number().int().positive(),
      lastRecalledAt: z.string().datetime({ offset: true }),
    }).strict()).max(64),
  }).strict(),
}).strict()

type RecallTelemetryItem = z.infer<typeof recallTelemetryResultSchema>['value']['items'][number]

const RECALL_TELEMETRY_POLL_MS = 10_000

/**
 * The recall side can report UNKNOWN when a Skill's provider is not one of the
 * well-known ones, so it cannot reuse the proposal-inbox helper that only
 * knows PROJECT and USER.
 */
function describeRecallScope(scope: RecallTelemetryItem['scope']): string {
  if (scope === 'PROJECT') return '仅当前项目可用'
  if (scope === 'USER') return '所有项目可用'
  return '来源未知'
}

/**
 * "Which Skills were handed to the model" — a different question from the
 * activity list above, which answers "what did Run2Skill publish". Kept as its
 * own section so the two numbers never read as one.
 */
export function RecallTelemetrySection(props: {
  readonly workspaceId?: string
  readonly call: RecallTelemetryCall
  readonly active: boolean
  readonly scopeGeneration: number
  readonly hostDataEpoch?: number
  readonly pollMs?: number
}): ReactElement {
  const scopeIdentity = JSON.stringify([
    props.workspaceId ?? null,
    props.scopeGeneration,
    props.hostDataEpoch ?? 0,
  ])
  const [state, setState] = useState<{
    readonly phase: 'IDLE' | 'LOADING' | 'READY' | 'ERROR'
    readonly items: readonly RecallTelemetryItem[]
    readonly scopeIdentity?: string
  }>({ phase: 'IDLE', items: [] })
  const visibleState = state.scopeIdentity === scopeIdentity ? state : { phase: 'IDLE' as const, items: [] }
  useEffect(() => {
    if (!props.active) return
    const abort = new AbortController()
    setState({ phase: 'LOADING', items: [], scopeIdentity })
    void (async () => {
      let revision: string | undefined
      while (!abort.signal.aborted) {
        const result = await props.call({
          apiVersion: 1,
          currentScope: currentScope(props.workspaceId, props.scopeGeneration),
          ...(revision === undefined ? {} : { expectedVisibilityRevision: revision }),
        }, abort.signal)
        if (abort.signal.aborted) return
        const parsed = recallTelemetryResultSchema.safeParse(result)
        if (
          recentSkillActivityVisibilityStaleSchema.safeParse(result).success
          || !parsed.success
          || (revision !== undefined && parsed.data.value.visibilityRevision !== revision)
        ) {
          revision = undefined
          setState({ phase: 'LOADING', items: [], scopeIdentity })
          continue
        }
        revision = parsed.data.value.visibilityRevision
        setState({ phase: 'READY', items: parsed.data.value.items, scopeIdentity })
        await waitForActivityVisibilityPoll(abort.signal, props.pollMs ?? RECALL_TELEMETRY_POLL_MS)
      }
    })().catch(() => {
      if (!abort.signal.aborted) setState({ phase: 'ERROR', items: [], scopeIdentity })
    })
    return () => { abort.abort() }
  }, [
    props.active,
    props.call,
    props.hostDataEpoch,
    props.pollMs,
    props.scopeGeneration,
    props.workspaceId,
    scopeIdentity,
  ])
  return createElement('div', { className: css.sectionBody },
    visibleState.phase === 'LOADING' ? createElement('p', { role: 'status' }, '正在统计技能使用情况…') : null,
    visibleState.phase === 'ERROR' ? createElement('p', { role: 'alert' }, '技能使用情况暂不可用。') : null,
    visibleState.phase === 'READY' && visibleState.items.length === 0
      ? createElement('p', null, '最近 30 天没有 Skill 出现在召回候选里。')
      : null,
    visibleState.items.length === 0 ? null : createElement('ul', { className: css.activityList },
      ...visibleState.items.map(item => createElement('li', {
        className: css.activityItem,
        key: `${item.skillName}\u0000${item.scope}`,
      },
        createElement('div', { className: css.activitySummary },
          createElement('strong', null, item.skillName),
          createElement(Pill, null, `召回 ${item.recallCount} 次`),
          createElement(Pill, null, describeRecallScope(item.scope)),
        ),
        createElement('time', {
          dateTime: item.lastRecalledAt,
          className: css.muted,
        }, `最近一次 ${formatActivityTime(item.lastRecalledAt)}`),
      )),
    ),
    visibleState.phase === 'READY' && visibleState.items.length === 0 ? null : createElement('p', {
      className: css.muted,
    }, '只表示这些 Skill 的正文被读出来交给了模型，不代表模型真的用上了它们。'),
  )
}

const learningIssueSchema = z.object({
  workItemId: z.string().regex(/^wi_[a-f0-9]{64}$/),
  workItemRevision: z.number().int().safe().positive(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  failureCode: z.string().min(1).max(256),
  failureDetail: z.string().min(1).max(256).optional(),
  retryable: z.boolean(),
  attempt: z.number().int().nonnegative().max(3),
  requestBudgetUsed: z.number().int().nonnegative().max(2),
  modelRoute: z.object({
    provider: z.string().min(1).max(256),
    model: z.string().min(1).max(256),
  }).strict().optional(),
  calls: z.array(z.object({
    requestOrdinal: z.number().int().positive(),
    kind: z.string().min(1).max(256),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    outcome: z.string().min(1).max(256),
  }).strict()).max(2),
  attentionKind: z.enum(['SAFETY_STOP', 'PROCESSING_FAILURE', 'STALE_RESULT', 'NEEDS_DECISION']).optional(),
  currentStage: z.enum(['DETECTION', 'OWNERSHIP', 'RECALL', 'COVERAGE', 'GENERATION']).optional(),
  stages: z.array(z.object({
    stage: z.enum(['DETECTION', 'OWNERSHIP', 'RECALL', 'COVERAGE', 'GENERATION']),
    state: z.enum(['NOT_STARTED', 'COMPLETED', 'STOPPED']),
    modelCalls: z.object({
      total: z.number().int().nonnegative(),
      reserved: z.number().int().nonnegative(),
      succeeded: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      aborted: z.number().int().nonnegative(),
      timedOut: z.number().int().nonnegative(),
      outcomeUnknown: z.number().int().nonnegative(),
    }).strict(),
  }).strict()).max(5).optional(),
}).strict()
type LearningIssue = z.infer<typeof learningIssueSchema>
const learningIssuePageSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    apiVersion: z.literal(1),
    items: z.array(learningIssueSchema).max(20),
    nextCursor: z.string().regex(/^c_[1-9][0-9]*_[1-9][0-9]*_[a-f0-9]{64}$/).optional(),
  }).strict(),
}).strict()

const learningStageLabels: Record<NonNullable<LearningIssue['currentStage']>, string> = {
  DETECTION: '语义检测',
  OWNERSHIP: '重复保存检查',
  RECALL: '已有 Skill 检索',
  COVERAGE: '重复与合并判断',
  GENERATION: 'Skill 草稿生成',
}

function learningIssueDescription(item: LearningIssue): { readonly title: string; readonly detail: string } {
  if (item.failureCode === 'SESSION_TAIL_ADVANCED') return {
    title: '这次经验先不整理了',
    detail: '你在那段对话之后又继续说了话，系统担心拿旧内容做 Skill 会不准确，所以停下来等你决定。'
      + '这不是出错，已有 Skill、会话记录和日志都没有受影响。想整理的话，在当前对话里重新说明一遍做法，'
      + '等这一轮结束后会自动重新记录。',
  }
  if (item.failureCode === 'CATALOG_SCAN_TEMPORARY_FAILED') return {
    title: '已有 Skill 检索暂时失败',
    detail: item.retryable
      ? '模型服务暂时不可用。已完成的检测和检索结果已保留，可手动重试检索一次。'
      : '本次检索已停止。已完成的检测和失败信息已保留。',
  }
  if (item.failureCode === 'BASELINE_INCOMPLETE') return {
    title: '需要你确认是否已经保存过',
    detail: '系统缺少这段对话开始前的 Skill 清单，因此不能确定 Agent 是否已经保存过同类 Skill。'
      + '为了不重复生成，这次先停在等你确认。已有 Skill 和会话记录不受影响。',
  }
  if (item.failureCode === 'MODEL_TERMINAL_FAILURE') return {
    title: '自动沉淀未完成',
    detail: '模型没有返回可用的结果，本次自动沉淀未完成。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.failureCode === 'MODEL_OUTPUT_TRUNCATED') return {
    title: '语义判断没有完成',
    detail: '模型在返回简短判断前用完了本次输出额度，因此没有继续生成 Skill 草稿。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.failureCode === 'SESSION_CONTEXT_UNAVAILABLE') return {
    title: '自动沉淀已停止',
    detail: '任务结束后没能恢复当时的会话信息，无法确认 Agent 是否已经保存过同类 Skill。为避免重复生成，本次已停止。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.failureCode === 'SESSION_SNAPSHOT_UNAVAILABLE') return {
    title: '自动沉淀已停止',
    detail: '没能读取任务结束时的会话快照，无法确认 Skill 状态是否稳定。为避免重复生成，本次已停止。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.failureCode === 'SESSION_LOG_UNAVAILABLE') return {
    title: '自动沉淀已停止',
    detail: '没能完整读取本次任务的会话记录，无法确认 Agent 是否已经保存过同类 Skill。为避免重复生成，本次已停止。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.failureCode === 'SESSION_WINDOW_INCOMPLETE') return {
    title: '自动沉淀已停止',
    detail: '本次任务的会话记录不完整或超出安全检查范围，无法可靠判断是否已经生成过 Skill。为避免重复生成，本次已停止。',
  }
  if (item.failureCode === 'SESSION_CHANGED_DURING_CHECK') return {
    title: '自动沉淀已停止',
    detail: '核对期间会话又发生了变化，当前结果已经失效。为避免使用过期记录或重复生成，本次已停止。',
  }
  if (item.failureCode === 'OWNERSHIP_ANALYSIS_UNAVAILABLE' || item.failureCode === 'OBSERVATION_FAILED') return {
    title: '自动沉淀已停止',
    detail: '系统没能完整核对本次任务结束时的 Skill 状态和 Agent 操作记录，因此无法确认是否已经保存过同类 Skill。为避免重复生成，本次已停止。已有 Skill 和原始会话记录不受影响。',
  }
  if (item.attentionKind === 'STALE_RESULT') return {
    title: '自动沉淀结果已过期',
    detail: '生成依据已经发生变化，本次结果已停止使用，以免覆盖新的 Skill 状态。',
  }
  if (item.attentionKind === 'NEEDS_DECISION') return {
    title: '自动沉淀需要确认',
    detail: '系统无法明确判断是否还需要生成 Skill，因此没有自动继续。',
  }
  if (item.attentionKind === 'SAFETY_STOP') return {
    title: '自动沉淀已停止',
    detail: '系统无法确认继续处理是否安全，因此本次自动沉淀已停止。已有 Skill 和原始会话记录不受影响。',
  }
  return {
    title: '这次没有整理出 Skill',
    detail: '系统在处理过程中停下了，没有继续往下做。'
      + '已有 Skill、会话记录和日志都没有受影响；如果还想整理，可以在当前对话里重新说明一遍做法。',
  }
}

/**
 * 这些失败码代表「系统按设计自动跳过」，没有任何需要用户决定的事。
 *
 * 它们此前被当成「待处理」逐条列出，每张卡片上只有一个「不再处理这次经验」按钮 ——
 * 用户的原话是「只有 1 个选项等于没有选择」。既然没有选项，就不该伪装成一个选择。
 */
const AUTO_SKIPPED_FAILURES: ReadonlySet<string> = new Set([
  'SESSION_TAIL_ADVANCED',
  'SESSION_CHANGED_DURING_CHECK',
])

function describeStageSummary(stages: NonNullable<LearningIssue['stages']>): string {
  const stopped = stages.find(stage => stage.state === 'STOPPED')
  if (stopped !== undefined) return `停在了「${learningStageLabels[stopped.stage]}」这一步，后面的步骤没有开始。`
  const completed = stages.filter(stage => stage.state === 'COMPLETED').length
  if (completed === stages.length) return `${String(stages.length)} 个步骤全部完成。`
  return `已完成 ${String(completed)} 个步骤，其余步骤尚未开始。`
}

function stageDescription(stage: NonNullable<LearningIssue['stages']>[number]): string {
  const label = learningStageLabels[stage.stage]
  if (stage.state === 'NOT_STARTED') return `${label}：未开始`
  if (stage.state === 'STOPPED') return `${label}：未完成`
  if (stage.modelCalls.total === 0) return `${label}：已完成`
  const succeeded = stage.modelCalls.succeeded === 0 ? '' : `，成功 ${String(stage.modelCalls.succeeded)} 次`
  return `${label}：已完成（模型调用 ${String(stage.modelCalls.total)} 次${succeeded}）`
}

function attentionValue(value: unknown): AttentionProjection | undefined {
  if (value === null || typeof value !== 'object' || !('ok' in value) || value.ok !== true || !('value' in value)) {
    return undefined
  }
  const projection = value.value as Partial<AttentionProjection>
  if (
    projection.apiVersion !== 1
    || !Array.isArray(projection.actions)
    || !Array.isArray(projection.runtimeWarnings)
  ) return undefined
  return projection as AttentionProjection
}

const seenAttentionKeys = new Set<string>()
const ATTENTION_SETTINGS_POLL_INTERVAL_MS = 10_000

function currentScope(workspaceId: string | undefined, generation: number) {
  return workspaceId === undefined
    ? { kind: 'USER_ONLY' as const, generation }
    : { kind: 'WORKSPACE' as const, generation, workspaceId }
}

export function Run2skillAttentionToast(props: {
  readonly sessionId: string
  readonly workspaceId?: string
  readonly callAttention: AttentionCall
}): ReactElement | null {
  const [toast, setToast] = useState<{ readonly sequence: number; readonly count: number }>()
  const scopeGeneration = useRef(0)
  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let sequence = 0
    const generation = ++scopeGeneration.current
    const refresh = async (): Promise<void> => {
      try {
        const projection = attentionValue(await props.callAttention({
          apiVersion: 1,
          currentScope: currentScope(props.workspaceId, generation),
          sessionId: props.sessionId,
        }, abort.signal))
        if (projection === undefined || abort.signal.aborted) return
        const keys = [
          ...projection.actions.map(action => action.actionKey),
          ...projection.runtimeWarnings.map(warning => warning.noticeKey),
        ].filter(key => /^act_[a-f0-9]{64}$|^notice_[a-f0-9]{64}$/.test(key))
        const fresh = keys.filter(key => !seenAttentionKeys.has(key))
        if (fresh.length > 0) {
          for (const key of fresh) seenAttentionKeys.add(key)
          sequence += 1
          setToast({ sequence, count: fresh.length })
        }
      } catch {
        // An unavailable or untrusted Attention response is not an empty queue and creates no Header chrome.
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => { void refresh() }, 10_000)
      }
    }
    void refresh()
    return () => {
      abort.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [props.callAttention, props.sessionId, props.workspaceId])
  if (toast === undefined) return null
  return createElement(Toast, {
    key: toast.sequence,
    icon: createElement(IconWarningOutlineMedium),
    text: `Run2Skill 有 ${String(toast.count)} 项需要处理，请前往左侧栏 → 插件 → Run2Skill`,
    onDone: () => { setToast(undefined) },
  })
}

function ProposalSettingsSection(props: {
  readonly workspaceId?: string
  readonly callReview: ProposalReviewCall
  readonly active: boolean
  readonly actions: readonly AttentionAction[]
  readonly onMutationSettled: () => void
  readonly onPublicationFeedback: (feedback: ProposalMutationFeedback) => void
  readonly scopeGeneration: number
}): ReactElement {
  const scopeAccessRef = useRef<ProposalScopeAccess>({
    currentScope: currentScope(props.workspaceId, props.scopeGeneration),
    actions: [],
  })
  scopeAccessRef.current = {
    currentScope: currentScope(props.workspaceId, props.scopeGeneration),
    actions: props.actions.flatMap(action => (
      action.subjectId === undefined
      || action.proposalRef === undefined
      || !['REVIEW_PROPOSAL', 'REFRESH_PROPOSAL', 'RETRY_PUBLICATION'].includes(action.kind ?? '')
        ? []
        : [{
            actionKey: action.actionKey,
            subjectId: action.subjectId,
            kind: action.kind as 'REVIEW_PROPOSAL' | 'REFRESH_PROPOSAL' | 'RETRY_PUBLICATION',
            proposalRef: action.proposalRef,
          }]
    )),
  }
  const controller = useMemo(
    () => new ProposalInboxController(
      props.workspaceId ?? '__run2skill_user_only__',
      props.callReview,
      undefined,
      {
        attentionDriven: true,
        scopeAccess: () => scopeAccessRef.current,
        onPublicationFeedback: props.onPublicationFeedback,
      },
    ),
    [props.callReview, props.scopeGeneration, props.workspaceId],
  )
  useEffect(() => {
    if (!props.active) controller.pause()
    controller.start()
    return () => { controller.dispose() }
  }, [controller])
  useEffect(() => {
    if (props.active) {
      controller.resume()
      void controller.open()
    } else {
      controller.pause()
      controller.close()
    }
  }, [controller, props.active])
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot)
  useEffect(() => {
    const selected = state.selectedProposalId
    if (
      props.active
      && selected !== undefined
      && state.detailPhase === 'LOADING'
      && state.announcement === '已生成新草稿，请重新审核'
      && scopeAccessRef.current.actions.some(action => action.proposalRef.proposalId === selected)
    ) void controller.select(selected)
  }, [controller, props.active, props.actions, state.announcement, state.detailPhase, state.selectedProposalId])
  const [filter, setFilter] = useState('')
  const [textMode, setTextMode] = useState<'SAFE' | 'RAW'>('SAFE')
  const [rejectConfirm, setRejectConfirm] = useState(false)
  const rejectTriggerRef = useRef<HTMLButtonElement | null>(null)
  const actionableItems = actionableProposalItems(props.actions, state.items)
  const showFilter = actionableItems.length > 1
  const items = showFilter
    ? actionableItems.filter(item => `${item.name} ${item.description} ${item.kind}`
      .toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
    : actionableItems
  const selectedActionable = items.some(item => item.proposalRef.proposalId === state.selectedProposalId)
  if (props.actions.length === 0) return createElement(Fragment)
  return createElement('div', { className: css.attentionGroup },
    createElement('div', {
      className: showFilter
        ? css.proposalToolbar
        : `${css.proposalToolbar} ${css.proposalToolbarCompact}`,
    },
      showFilter
        ? createElement(Input, {
            value: filter,
            placeholder: '筛选技能草稿',
            'aria-label': '筛选技能草稿',
            onChange: event => { setFilter(event.currentTarget.value) },
          })
        : null,
      createElement(Button, {
        variant: 'outline',
        size: 'sm',
        icon: createElement(IconRefreshOutlineMedium),
        onClick: () => { void controller.open() },
      }, '刷新'),
    ),
    state.listPhase === 'LOADING' ? createElement('p', { role: 'status' }, '正在加载待处理事项…') : null,
    state.listPhase === 'ERROR' ? createElement('p', { role: 'alert' }, '待处理事项暂不可用。') : null,
    createElement('div', { className: css.proposalLayout },
      createElement('ul', { className: css.proposalList },
        ...items.map(item => createElement('li', { key: item.proposalRef.proposalId },
          createElement(Button, {
            variant: 'outline',
            className: css.proposalListButton,
            'aria-current': state.selectedProposalId === item.proposalRef.proposalId ? 'true' : undefined,
            'aria-label': `${item.name}，${describeProposalKind(item.kind)}，${describeProposalScope(item.kind, item.persistenceScope)}，${describeProposalListItem(item)}`,
            disabled: state.mutationPending || state.detailPhase === 'LOADING',
            onClick: () => { void controller.select(item.proposalRef.proposalId) },
          },
          createElement('span', { className: css.proposalName }, item.name),
          createElement('span', { className: css.proposalMeta },
            `${describeProposalKind(item.kind)} · ${describeProposalScope(item.kind, item.persistenceScope)} · ${describeProposalListItem(item)}`,
          )),
        )),
      ),
      createElement('section', { className: css.detail, 'aria-label': '技能草稿详情' },
        !selectedActionable || state.detailPhase === 'IDLE'
          ? createElement('p', null, '选择一项查看审核事实。')
          : null,
        selectedActionable && state.detailPhase === 'LOADING'
          ? createElement('p', { role: 'status' }, '正在加载详情…')
          : null,
        selectedActionable && state.detailPhase === 'ERROR'
          ? createElement('p', { role: 'alert' }, '详情暂不可用。')
          : null,
        !selectedActionable || state.detail === undefined ? null : createElement(ProposalDetailView, {
          detail: state.detail,
          textMode,
          setTextMode,
          mutationPending: state.mutationPending,
          onApprove: () => { void controller.mutate('APPROVE').finally(props.onMutationSettled) },
          onReject: trigger => {
            rejectTriggerRef.current = trigger ?? null
            setRejectConfirm(true)
          },
          onRetry: () => { void controller.mutate('RETRY').finally(props.onMutationSettled) },
          onRefresh: () => { void controller.mutate('REFRESH').finally(props.onMutationSettled) },
          onRevise: feedback => { void controller.revise(feedback).finally(props.onMutationSettled) },
          canRevise: props.actions.some(action => (
            action.proposalRef?.proposalId === state.detail?.proposal.proposalId
            && action.availableActions?.includes('REVISE') === true
          )),
          onConfirmDiscard: () => { void controller.mutate('CONFIRM_DISCARD').finally(props.onMutationSettled) },
        }),
      ),
    ),
    createElement('p', {
      role: 'status', 'aria-live': 'polite', 'aria-atomic': true, className: css.status,
    }, state.announcement),
    createElement(RejectProposalModal, {
      open: rejectConfirm,
      disabled: state.mutationPending,
      triggerRef: rejectTriggerRef,
      onClose: () => { setRejectConfirm(false) },
      onConfirm: () => {
        setRejectConfirm(false)
        void controller.mutate('REJECT').finally(props.onMutationSettled)
      },
    }),
  )
}

export function LearningFailureSection(props: {
  readonly workspaceId?: string
  readonly call: ProposalReviewCall
  readonly active: boolean
  readonly actions: readonly AttentionAction[]
  readonly onMutationSettled: () => void
  readonly scopeGeneration?: number
  /** 上报「被自动跳过」的条数，供上层的「N 项待处理」按真实待办数显示。 */
  readonly onAutoSkipped?: (count: number) => void
}): ReactElement {
  const [phase, setPhase] = useState<'IDLE' | 'LOADING' | 'READY' | 'ERROR'>('IDLE')
  const [items, setItems] = useState<readonly LearningIssue[]>([])
  const [refreshGeneration, setRefreshGeneration] = useState(0)
  const [pending, setPending] = useState<string>()
  const [batchPending, setBatchPending] = useState(false)
  const [batchDismissOpen, setBatchDismissOpen] = useState(false)
  const batchDismissTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [dismiss, setDismiss] = useState<LearningIssue>()
  const dismissTriggerRef = useRef<HTMLButtonElement | null>(null)
  const learningActions = useMemo(() => new Map(props.actions.flatMap(action => (
    action.subjectId === undefined
    || !['RETRY_LEARNING', 'DISMISS_LEARNING'].includes(action.kind ?? '')
      ? []
      : [[action.subjectId, action] as const]
  ))), [props.actions])
  useEffect(() => {
    if (!props.active || learningActions.size === 0) {
      setPhase('IDLE')
      setItems([])
      return
    }
    const abort = new AbortController()
    setPhase('LOADING')
    void (async () => {
      const next: LearningIssue[] = []
      let cursor: string | undefined
      for (let page = 0; page < 10; page += 1) {
        const parsed = learningIssuePageSchema.safeParse(await props.call(
          'learning/issues/list',
          {
            apiVersion: 1,
            currentScope: currentScope(props.workspaceId, props.scopeGeneration ?? 1),
            limit: 20,
            ...(cursor === undefined ? {} : { cursor }),
          },
          abort.signal,
        ))
        if (!parsed.success) throw new Error('invalid learning issue response')
        next.push(...parsed.data.value.items.filter(item => learningActions.has(item.workItemId)))
        cursor = parsed.data.value.nextCursor
        if (cursor === undefined) {
          if (!abort.signal.aborted) {
            setItems(next)
            setPhase('READY')
          }
          return
        }
      }
      throw new Error('learning issue page limit exceeded')
    })().catch(() => {
      if (!abort.signal.aborted) {
        setItems([])
        setPhase('ERROR')
      }
    })
    return () => { abort.abort() }
  }, [learningActions, props.active, props.call, props.scopeGeneration, props.workspaceId, refreshGeneration])
  const mutate = (endpoint: 'learning/issues/retry' | 'learning/issues/dismiss', item: LearningIssue) => {
    if (pending !== undefined) return
    const selectedAction = learningActions.get(item.workItemId)
    if (selectedAction?.subjectId === undefined || selectedAction.kind === undefined) return
    setPending(item.workItemId)
    void props.call(endpoint, {
      apiVersion: 1,
      workItemId: item.workItemId,
      workItemRevision: item.workItemRevision,
      currentScope: currentScope(props.workspaceId, props.scopeGeneration ?? 1),
      action: {
        actionKey: selectedAction.actionKey,
        subjectId: selectedAction.subjectId,
        kind: selectedAction.kind,
        ...(selectedAction.proposalRef === undefined ? {} : { proposalRef: selectedAction.proposalRef }),
      },
      ...(endpoint === 'learning/issues/dismiss' ? { confirm: true } : {}),
    }, new AbortController().signal).then(result => {
      if (
        result === null
        || typeof result !== 'object'
        || !('ok' in result)
        || result.ok !== true
      ) throw new Error('learning issue mutation rejected')
      setItems(current => current.filter(candidate => candidate.workItemId !== item.workItemId))
      props.onMutationSettled()
    }).catch(() => { setPhase('ERROR') }).finally(() => { setPending(undefined) })
  }
  /** 自动跳过的一类：系统按设计停下，没有可选项。 */
  const skipped = items.filter(item => AUTO_SKIPPED_FAILURES.has(item.failureCode))
  /** 真正需要用户点一下（确认或重试）的一类。 */
  const actionable = items.filter(item => !AUTO_SKIPPED_FAILURES.has(item.failureCode))

  /**
   * 批量把一批条目标记为「不再处理」。
   *
   * 逐条串行调用、失败不中断其余：任何一条被后端拒绝（ACTION_STALE 等）都不该
   * 让用户点一次只收起一半却看不到原因。串行而不是并发，是因为 dismiss 会改同一份
   * 待处理列表，并发写同一张表只会互相踩 revision。
   */
  const dismissMany = (batch: readonly LearningIssue[]): void => {
    if (batchPending || pending !== undefined) return
    if (batch.length === 0) return
    setBatchPending(true)
    void (async () => {
      let failed = 0
      for (const item of batch) {
        const selected = learningActions.get(item.workItemId)
        if (selected?.subjectId === undefined || selected.kind === undefined) continue
        try {
          const result = await props.call('learning/issues/dismiss', {
            apiVersion: 1,
            workItemId: item.workItemId,
            workItemRevision: item.workItemRevision,
            currentScope: currentScope(props.workspaceId, props.scopeGeneration ?? 1),
            action: {
              actionKey: selected.actionKey,
              subjectId: selected.subjectId,
              kind: selected.kind,
              ...(selected.proposalRef === undefined ? {} : { proposalRef: selected.proposalRef }),
            },
            confirm: true,
          }, new AbortController().signal)
          if (result === null || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
            failed += 1
            continue
          }
          setItems(current => current.filter(candidate => candidate.workItemId !== item.workItemId))
        } catch {
          failed += 1
        }
      }
      props.onMutationSettled()
      if (failed > 0) setPhase('ERROR')
    })().finally(() => { setBatchPending(false) })
  }
  /** 自动跳过的那一批，一键收起。 */
  const acknowledgeSkipped = (): void => { dismissMany(skipped) }
  /**
   * 「一键处理」只收那些除了「不再处理」没有别的动作的条目。
   *
   * 带 RETRY 的条目一律留给用户单独决定：批量重试会连着打模型，而且这些条目
   * 重试往往有真实的选择含义（例如「继续生成草稿」还是「用已有 Skill」），
   * 不该被一次批量点击糊过去。
   */
  const dismissable = actionable.filter(item => {
    const selected = learningActions.get(item.workItemId)
    const available = selected?.availableActions ?? []
    return available.includes('DISMISS') && !available.includes('RETRY')
  })

  useEffect(() => {
    if (props.onAutoSkipped === undefined) return
    props.onAutoSkipped(learningActions.size === 0 ? 0 : skipped.length)
  }, [learningActions.size, props.onAutoSkipped, skipped.length])

  if (learningActions.size === 0) return createElement(Fragment)
  return createElement('section', { className: css.attentionGroup, 'aria-label': '自动沉淀未继续' },
    createElement('div', { className: css.toolbar },
      createElement('strong', null, actionable.length === 0
        ? '自动沉淀未继续'
        : `自动沉淀未继续 · ${String(actionable.length)} 项`),
      // 一条也显示：只有一条时逐条点和一键点是一回事，但把入口藏起来会让用户
      // 误以为「这里不能批量处理」，反而多找一遍。
      dismissable.length === 0
        ? null
        : createElement(Button, {
            variant: 'primary',
            size: 'sm',
            disabled: !props.active || pending !== undefined || batchPending,
            onClick: event => {
              batchDismissTriggerRef.current = event.currentTarget
              setBatchDismissOpen(true)
            },
          }, `一键全部不再处理（${String(dismissable.length)} 条）`),
      createElement(Button, {
        variant: 'outline',
        size: 'sm',
        icon: createElement(IconRefreshOutlineMedium),
        disabled: !props.active || pending !== undefined || batchPending,
        onClick: () => { setRefreshGeneration(value => value + 1) },
      }, '刷新详情'),
    ),
    phase === 'LOADING' ? createElement('p', { role: 'status' }, '正在加载自动沉淀详情…') : null,
    phase === 'ERROR' ? createElement('p', { role: 'alert' }, '自动沉淀详情暂不可用，请保持 DSH 运行并稍后重试。') : null,
    skipped.length === 0
      ? null
      : createElement('div', { className: css.detail, 'data-run2skill-auto-skipped': true },
          createElement('strong', null, `${String(skipped.length)} 次经验没有整理，这是正常的`),
          createElement('p', null,
            '你在那段对话之后又继续说了话，系统担心拿旧内容做 Skill 不准确，就自动停下了。'
            + '不需要你做任何决定，已有 Skill、会话记录和日志都没有受影响。'
            + '想整理的话，在当前对话里重新说明一遍做法，等这一轮结束后会重新记录一次。'),
          createElement('div', { className: css.actions },
            createElement(Button, {
              variant: 'outline',
              disabled: batchPending || pending !== undefined,
              onClick: () => { acknowledgeSkipped() },
            }, batchPending ? '正在收起…' : `知道了，收起这 ${String(skipped.length)} 条`),
          ),
        ),
    ...actionable.map(item => {
      const action = learningActions.get(item.workItemId)
      const busy = pending === item.workItemId
      const isCoverageConfirmation = item.failureCode === 'COVERED_NEEDS_CONFIRMATION'
      const description = isCoverageConfirmation
        ? {
            title: '发现可能重复的 Skill',
            detail: 'Run2Skill 发现已有 Skill 可能已经包含这次经验，因此暂停生成新草稿。请选择下一步。',
          }
        : learningIssueDescription({ ...item, retryable: item.retryable && action?.availableActions?.includes('RETRY') === true })
      return createElement('article', { className: css.detail, key: item.workItemId },
        createElement('strong', null, description.title),
        createElement('p', null, description.detail),
        item.stages === undefined
          ? item.calls.length === 0 ? null : createElement('p', null, `已记录模型调用 ${String(item.calls.length)} 次`)
          : createElement('p', { className: css.muted }, describeStageSummary(item.stages)),
        item.modelRoute === undefined && item.stages === undefined
          ? null
          : createElement('details', { className: css.technicalDetails },
              createElement('summary', null, '本次处理的技术信息'),
              item.modelRoute === undefined
                ? null
                : createElement('p', null, `使用的模型：${item.modelRoute.model}（${item.modelRoute.provider}）`),
              item.stages === undefined
                ? null
                : createElement('div', null,
                    ...item.stages.map(stage => createElement('p', { key: stage.stage }, stageDescription(stage))),
                  ),
            ),
        createElement('div', { className: css.actions },
          action?.availableActions?.includes('RETRY') === true
            ? createElement(Button, {
                variant: 'primary',
                disabled: busy || pending !== undefined,
                onClick: () => { mutate('learning/issues/retry', item) },
              }, busy
                ? '正在处理…'
                : isCoverageConfirmation ? '继续生成新 Skill 草稿'
                  : item.failureCode === 'CATALOG_SCAN_TEMPORARY_FAILED' ? '重试检索一次' : '重试学习')
            : null,
          action?.availableActions?.includes('DISMISS') === true
            ? createElement(Button, {
                variant: 'outline',
                disabled: busy || pending !== undefined,
                onClick: event => {
                  dismissTriggerRef.current = event.currentTarget
                  setDismiss(item)
                },
              }, isCoverageConfirmation ? '使用已有 Skill，不生成草稿' : '不再处理这次经验')
            : null,
        ),
      )
    }),
    createElement(ManagedConfirmationModal, {
      open: batchDismissOpen,
      title: `一键处理这 ${String(dismissable.length)} 条待处理？`,
      description: '会把这批条目从待处理列表里移除。已有 Skill、会话记录和日志都不会被删除；'
        + '如果后面还想整理哪些经验，在对话里重新说明一遍做法即可。'
        + '带「重试」选项的条目不会被动到，仍然留在下面等你单独决定。',
      disabled: batchPending || pending !== undefined,
      triggerRef: batchDismissTriggerRef,
      onClose: () => { setBatchDismissOpen(false) },
      confirmLabel: batchPending ? '正在处理…' : '全部不再处理',
      onConfirm: () => {
        const batch = dismissable
        setBatchDismissOpen(false)
        dismissMany(batch)
      },
    }),
    createElement(ManagedConfirmationModal, {
      open: dismiss !== undefined,
      title: dismiss?.failureCode === 'COVERED_NEEDS_CONFIRMATION'
        ? '使用已有 Skill，不生成新草稿？'
        : '不再处理这次经验？',
      description: dismiss?.failureCode === 'COVERED_NEEDS_CONFIRMATION'
        ? '移除此待处理项，继续使用已有 Skill。'
        : '只会把这条待处理事项从列表里移除。已有 Skill、会话记录和日志都不会被删除，'
          + '以后想再整理，重新说明一遍做法即可。',
      disabled: pending !== undefined,
      triggerRef: dismissTriggerRef,
      onClose: () => { setDismiss(undefined) },
      confirmLabel: dismiss?.failureCode === 'COVERED_NEEDS_CONFIRMATION' ? '使用已有 Skill' : '不再处理',
      onConfirm: () => {
        const selected = dismiss
        setDismiss(undefined)
        if (selected !== undefined) mutate('learning/issues/dismiss', selected)
      },
    }),
  )
}

export function RejectProposalModal(props: {
  readonly open: boolean
  readonly disabled: boolean
  readonly triggerRef: RefObject<HTMLButtonElement | null>
  readonly onClose: () => void
  readonly onConfirm: () => void
}): ReactElement {
  return createElement(ManagedConfirmationModal, {
    ...props,
    title: '确认放弃这份技能草稿？',
    description: '移除这份待处理草稿，保留已有 Skill。',
    confirmLabel: '确认放弃',
  })
}

function ManagedConfirmationModal(props: {
  readonly open: boolean
  readonly disabled: boolean
  readonly triggerRef: RefObject<HTMLButtonElement | null>
  readonly title: string
  readonly description: string
  readonly confirmLabel: string
  readonly onClose: () => void
  readonly onConfirm: () => void
}): ReactElement {
  const contentRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef<(() => void) | null>(props.onClose)
  onCloseRef.current = props.onClose
  useEffect(() => {
    if (!props.open || typeof document === 'undefined') return
    const dialog = contentRef.current?.closest<HTMLElement>('[role="dialog"]')
    const initial = dialog?.querySelector<HTMLElement>('[autofocus]')
      ?? dialog?.querySelector<HTMLElement>(focusableSelector)
    const onFocus = (event: FocusEvent) => {
      if (dialog != null && event.target instanceof Node && !dialog.contains(event.target)) initial?.focus()
    }
    const onKeyboardEvent = (event: KeyboardEvent) => {
      if (dialog == null) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        onCloseRef.current?.()
      } else if (event.key === 'Tab') {
        trapDialogTab(event.key, event.shiftKey, () => { event.preventDefault() }, dialog, document.activeElement)
      }
    }
    document.addEventListener('focusin', onFocus, true)
    document.addEventListener('keydown', onKeyboardEvent, true)
    initial?.focus()
    return () => {
      document.removeEventListener('focusin', onFocus, true)
      document.removeEventListener('keydown', onKeyboardEvent, true)
      props.triggerRef.current?.focus()
    }
  }, [props.open, props.triggerRef])
  return createElement(Modal, {
    open: props.open,
    title: props.title,
    closeLabel: '取消',
    description: props.description,
    onClose: props.onClose,
    footer: createElement('div', { className: css.actions },
      createElement(Button, {
        variant: 'ghost',
        autoFocus: true,
        disabled: props.disabled,
        onClick: props.onClose,
      }, '取消'),
      createElement(Button, {
        variant: 'primary',
        disabled: props.disabled,
        onClick: props.onConfirm,
      }, props.confirmLabel),
    ),
  }, createElement('div', { ref: contentRef }))
}

export function actionableProposalItems(
  actions: readonly AttentionAction[],
  items: readonly ProposalListItem[],
): readonly ProposalListItem[] {
  const identities = new Set(actions.flatMap(action => (
    action.subjectId === undefined
    || action.proposalRef === undefined
    || !['REVIEW_PROPOSAL', 'REFRESH_PROPOSAL', 'RETRY_PUBLICATION'].includes(action.kind ?? '')
      ? []
      : [`${action.subjectId}\u0000${action.proposalRef.proposalId}\u0000${String(action.proposalRef.revision)}\u0000${action.proposalRef.digest}`]
  )))
  return items.filter(item => identities.has(
    `${item.workItemId}\u0000${item.proposalRef.proposalId}\u0000${String(item.proposalRef.revision)}\u0000${item.proposalRef.digest}`,
  ))
}

export function hostTabVisible(element: Element | null): boolean {
  return element !== null && element.closest('[hidden]') === null
}

function useHostTabVisibility(): {
  readonly ref: RefObject<HTMLDivElement>
  readonly visible: boolean
} {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const update = () => { setVisible(hostTabVisible(ref.current)) }
    update()
    if (ref.current === null || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(update)
    let current: Element | null = ref.current
    while (current !== null) {
      observer.observe(current, { attributes: true, attributeFilter: ['hidden'] })
      current = current.parentElement
    }
    return () => { observer.disconnect() }
  }, [])
  return { ref, visible }
}

export function AttentionSettingsSummary(props: {
  readonly active?: boolean
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly callAttention: AttentionCall
  readonly refreshGeneration: number
  readonly onProjection: (value: AttentionProjection | undefined) => void
  /**
   * 其中有多少条属于「系统自动跳过、没有可选项」。
   *
   * 它们也出现在 `actions` 里（带一个 DISMISS），所以直接显示 `actions.length`
   * 会让用户看到「5 项可操作事项」却只有「不再处理」一个按钮 —— 这次就是被这么问的。
   * 计数只报真正需要用户决定的那部分。
   */
  readonly autoSkipped?: number
}): ReactElement {
  const [state, setState] = useState<
    { readonly phase: 'LOADING' | 'READY' | 'UNAVAILABLE'; readonly value?: AttentionProjection }
  >({ phase: 'LOADING' })
  const requestGeneration = useRef(0)
  const activeAbort = useRef<AbortController>()
  const currentValue = useRef<AttentionProjection>()
  const currentScopeIdentity = useRef<string>()
  const scopeIdentity = `${props.sessionId ?? ''}:${props.workspaceId ?? ''}`
  const refresh = useCallback(() => {
    activeAbort.current?.abort()
    const abort = new AbortController()
    activeAbort.current = abort
    const generation = ++requestGeneration.current
    const scopeChanged = currentScopeIdentity.current !== scopeIdentity
    currentScopeIdentity.current = scopeIdentity
    if (scopeChanged) currentValue.current = undefined
    if (currentValue.current === undefined) {
      setState({ phase: 'LOADING' })
      props.onProjection(undefined)
    }
    void props.callAttention({
      apiVersion: 1,
      currentScope: currentScope(props.workspaceId, generation),
      ...(props.sessionId === undefined ? {} : { sessionId: props.sessionId }),
    }, abort.signal).then(result => {
      if (abort.signal.aborted || requestGeneration.current !== generation) return
      const value = attentionValue(result)
      if (value === undefined) {
        if (currentValue.current === undefined) {
          setState({ phase: 'UNAVAILABLE' })
          props.onProjection(undefined)
        }
        return
      }
      currentValue.current = value
      setState({ phase: 'READY', value })
      props.onProjection(value)
    }, () => {
      if (abort.signal.aborted || requestGeneration.current !== generation) return
      if (currentValue.current === undefined) {
        setState({ phase: 'UNAVAILABLE' })
        props.onProjection(undefined)
      }
    })
    return () => {
      abort.abort()
      if (activeAbort.current === abort) activeAbort.current = undefined
    }
  }, [props.callAttention, props.onProjection, props.refreshGeneration, props.sessionId, props.workspaceId, scopeIdentity])
  useEffect(() => {
    if (props.active === false) {
      activeAbort.current?.abort()
      activeAbort.current = undefined
      return
    }
    refresh()
    const timer = setInterval(() => { refresh() }, ATTENTION_SETTINGS_POLL_INTERVAL_MS)
    return () => {
      clearInterval(timer)
      activeAbort.current?.abort()
      activeAbort.current = undefined
    }
  }, [props.active, refresh])
  const value = state.value
  const staleGeneration = value?.generation?.restartRequired === true ? value.generation : undefined
  if (
    value === undefined
    || (
      value.actions.length === 0
      && value.runtimeWarnings.length === 0
      && staleGeneration === undefined
      && value.projectCompleteness !== 'UNKNOWN'
      && value.runtimeCompleteness !== 'UNKNOWN'
    )
  ) return createElement(Fragment)
  return createElement('div', { className: css.toolbar },
    createElement(Fragment, null,
      createElement(Pill, null, (() => {
        const skipped = Math.min(props.autoSkipped ?? 0, value.actions.length)
        const remaining = value.actions.length - skipped
        if (skipped > 0 && remaining === 0) return '没有需要你决定的事项'
        return `${String(remaining)} 项可操作事项`
      })()),
      value.projectCompleteness === 'UNAVAILABLE'
        ? createElement(Pill, null, '未选择当前项目')
        : value.projectCompleteness === 'UNKNOWN'
          ? createElement(Pill, null, '当前项目的待处理状态暂时无法确认')
          : null,
      value.runtimeCompleteness === 'UNKNOWN' ? createElement(Pill, null, '未保存数量未知') : null,
      ...value.runtimeWarnings.map(warning => createElement('span', {
        key: warning.noticeKey,
        role: 'alert',
      }, warning.message ?? '存在尚未持久化的学习信号。')),
      staleGeneration === undefined
        ? null
        : createElement('span', {
          key: `generation-${staleGeneration.diskGeneration}`,
          role: 'alert',
          className: css.generationBanner,
        }, staleGeneration.message),
    ),
  )
}

export function Run2skillSettingsPage(props: {
  readonly controller: RetrievalSettingsController
  readonly purgeController: PurgeSettingsController
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly callAttention: AttentionCall
  readonly callReview: ProposalReviewCall
  readonly callActivity: RecentSkillActivityCall
  readonly callRecallTelemetry?: RecallTelemetryCall
  readonly callLearningStatus?: LearningStatusCall
  readonly callConsolidation?: ConsolidationCall
  readonly callModelCatalog?: ModelCatalogCall
  readonly callDetectionRoutes?: DetectionRoutesCall
  readonly saveDetectionRoutes?: SaveDetectionRoutesCall
  readonly useSessions?: <T>(selector: (state: SessionSelectionSnapshot) => T) => T
  readonly useWorkspaces?: <T>(selector: (state: {
    readonly items: readonly { readonly workspaceId: string; readonly sessionIds?: readonly string[] }[]
  }) => T) => T
}): ReactElement {
  const liveSessionId = props.useSessions?.(selectedSessionId)
  const liveWorkspaceId = props.useWorkspaces?.(state => state.items
    .find(workspace => workspace.sessionIds?.includes(liveSessionId ?? ''))?.workspaceId)
  const workspaceId = props.useSessions === undefined ? props.workspaceId : liveWorkspaceId
  const sessionId = props.useSessions === undefined ? props.sessionId : liveSessionId
  const [open, setOpen] = useState(() => new Set(['status', 'consolidation', 'attention']))
  const hostTab = useHostTabVisibility()
  const [attention, setAttention] = useState<AttentionProjection>()
  const [attentionRefresh, setAttentionRefresh] = useState(0)
  const [autoSkipped, setAutoSkipped] = useState(0)
  const [scopeGeneration, setScopeGeneration] = useState(1)
  const [publicationFeedback, setPublicationFeedback] = useState<{
    readonly scopeIdentity: string
    readonly value: ProposalMutationFeedback
  }>()
  const purgeState = useSyncExternalStore(
    props.purgeController.subscribe,
    props.purgeController.snapshot,
    props.purgeController.snapshot,
  )
  const purgeDataChanging = purgeState.mutationPending
    || purgeState.status?.state === 'IN_PROGRESS'
    || purgeState.inProgressReceipt?.state === 'IN_PROGRESS'
  const feedbackScopeIdentity = JSON.stringify([sessionId, workspaceId, scopeGeneration, purgeState.hostDataEpoch, purgeDataChanging])
  const feedbackScopeRef = useRef(feedbackScopeIdentity)
  feedbackScopeRef.current = feedbackScopeIdentity
  const visibleFeedback = publicationFeedback?.scopeIdentity === feedbackScopeIdentity ? publicationFeedback.value : undefined
  useEffect(() => {
    setPublicationFeedback(undefined)
  }, [sessionId, workspaceId, purgeState.hostDataEpoch, purgeDataChanging])
  useEffect(() => {
    setAttention(undefined)
    setAutoSkipped(0)
    setScopeGeneration(value => value + 1)
  }, [sessionId, workspaceId])
  const attentionEmpty = attention !== undefined
    && attention.actions.length === 0
    && attention.runtimeWarnings.length === 0
    && attention.projectCompleteness !== 'UNKNOWN'
    && attention.runtimeCompleteness !== 'UNKNOWN'
  const disclosure = (
    id: string,
    title: string,
    icon: ReactElement,
    content: ReactElement,
    collapsedContent?: ReactElement,
  ): ReactElement => createElement('section', { className: css.section, key: id },
    createElement(DisclosureRow, {
      icon,
      title,
      rowClassName: css.sectionHeader,
      titleClassName: css.sectionTitle,
      open: open.has(id),
      expandable: true,
      expandOnRowClick: true,
      collapsedContent,
      onToggle: () => {
        setOpen(previous => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      },
    }, content),
  )
  return createElement('div', { ref: hostTab.ref, className: css.page, 'data-run2skill-settings-page': true },
    visibleFeedback === undefined ? null : createElement('div', { className: css.publicationFeedback },
      createElement('p', { role: 'status', 'aria-live': 'polite', 'aria-atomic': true },
        visibleFeedback.publicationOutcome === 'PUBLISHED'
          ? `已保存「${visibleFeedback.name}」· ${describePersistenceScope(visibleFeedback.persistenceScope)}`
          : describeProposalOutcome(visibleFeedback)),
      visibleFeedback.publicationOutcome === 'PUBLISHED' ? createElement(Fragment, null,
        createElement('p', null, '下次相关任务时，Agent 可加载此 Skill。'),
        createElement(Button, {
          variant: 'outline', size: 'sm', onClick: () => { setOpen(previous => new Set([...previous, 'activity'])) },
        }, '查看最近活动')) : null,
    ),
    props.callLearningStatus === undefined ? null : disclosure('status', '整理状态', createElement(IconSparkleMedium),
      createElement(LearningStatusSection, {
        key: JSON.stringify([sessionId ?? null, workspaceId ?? null, scopeGeneration, purgeState.hostDataEpoch]),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        scopeGeneration,
        active: hostTab.visible && open.has('status') && !purgeDataChanging,
        call: props.callLearningStatus,
      })),
    props.callConsolidation === undefined ? null : disclosure('consolidation', '一键静默整理', createElement(IconRefreshOutlineMedium),
      createElement(SilentConsolidationSection, {
        key: JSON.stringify([purgeState.hostDataEpoch]),
        active: hostTab.visible && open.has('consolidation') && !purgeDataChanging,
        call: props.callConsolidation,
      })),
    disclosure('attention', '需要处理', createElement(IconWarningOutlineMedium),
      createElement('div', { className: css.sectionBody },
        createElement(AttentionSettingsSummary, {
          active: hostTab.visible && open.has('attention'),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          callAttention: props.callAttention,
          refreshGeneration: attentionRefresh,
          onProjection: setAttention,
          autoSkipped,
        }),
        attention?.actions.some(action => ['REVIEW_PROPOSAL', 'REFRESH_PROPOSAL', 'RETRY_PUBLICATION'].includes(action.kind ?? '')) === true
          ? createElement(ProposalSettingsSection, {
              key: feedbackScopeIdentity,
              ...(workspaceId === undefined ? {} : { workspaceId }),
              callReview: props.callReview,
              active: hostTab.visible && open.has('attention') && !purgeDataChanging,
              actions: attention.actions,
              onMutationSettled: () => { setAttentionRefresh(value => value + 1) },
              onPublicationFeedback: value => {
                if (feedbackScopeRef.current === feedbackScopeIdentity && !purgeDataChanging) {
                  setPublicationFeedback({ scopeIdentity: feedbackScopeIdentity, value })
                }
              },
              scopeGeneration,
            })
          : null,
        createElement(LearningFailureSection, {
          ...(workspaceId === undefined ? {} : { workspaceId }),
          call: props.callReview,
          active: hostTab.visible && open.has('attention'),
          actions: attention?.actions ?? [],
          onMutationSettled: () => { setAttentionRefresh(value => value + 1) },
          onAutoSkipped: setAutoSkipped,
          scopeGeneration,
        }),
        attentionEmpty ? createElement('p', { className: css.empty }, '暂无') : null,
      )),
    disclosure('activity', '最近活动', createElement(IconSparkleMedium),
      createElement(RecentSkillActivitySection, {
        key: JSON.stringify([
          workspaceId ?? null,
          scopeGeneration,
          purgeState.hostDataEpoch,
          hostTab.visible && open.has('activity') && !purgeDataChanging,
        ]),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        call: props.callActivity,
        active: hostTab.visible && open.has('activity') && !purgeDataChanging,
        scopeGeneration,
        hostDataEpoch: purgeState.hostDataEpoch,
      }), createElement(Pill, null, '最近 7 天')),
    props.callRecallTelemetry === undefined ? null : disclosure('recall', '技能使用情况', createElement(IconSparkleMedium),
      createElement(RecallTelemetrySection, {
        key: JSON.stringify([
          workspaceId ?? null,
          scopeGeneration,
          purgeState.hostDataEpoch,
          hostTab.visible && open.has('recall') && !purgeDataChanging,
        ]),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        call: props.callRecallTelemetry,
        active: hostTab.visible && open.has('recall') && !purgeDataChanging,
        scopeGeneration,
        hostDataEpoch: purgeState.hostDataEpoch,
      }), createElement(Pill, null, '最近 30 天')),
    disclosure('detection', '语义检测用哪个模型', createElement(IconSettingsOutlineMedium),
      createElement('div', { className: css.sectionBody }, createElement(DetectionRouteSection, {
        ...(props.callModelCatalog === undefined ? {} : { callCatalog: props.callModelCatalog }),
        ...(props.callDetectionRoutes === undefined ? {} : { callRoutes: props.callDetectionRoutes }),
        ...(props.saveDetectionRoutes === undefined ? {} : { saveRoutes: props.saveDetectionRoutes }),
        active: hostTab.visible && open.has('detection'),
      }))),
    disclosure('retrieval', 'Skill 召回', createElement(IconSettingsOutlineMedium),
      createElement('div', { className: css.sectionBody }, createElement(RetrievalSettingsSection, { controller: props.controller }))),
    disclosure('purge', '缓存清理', createElement(IconTrashOutlineMedium),
      createElement('div', { className: css.sectionBody },
        createElement(PurgeSettingsSection, {
          controller: props.purgeController,
          active: hostTab.visible && open.has('purge'),
          onCompleted: () => { setAttentionRefresh(value => value + 1) },
        }),
      )),
  )
}

export interface Run2skillClientContext {
  readonly inject: Context['inject']
  readonly remote: TypertClientRemote
  readonly configForms: { get<T>(entryId: string): ClientSettingsScope<T> }
  readonly sessions?: { readonly list: {
    getSnapshot(): SessionSelectionSnapshot
    subscribe?(listener: () => void): () => void
  } }
  readonly workspaces: { readonly list: {
    getSnapshot(): { readonly items: readonly { readonly workspaceId: string; readonly sessionIds?: readonly string[] }[] }
    subscribe?(listener: () => void): () => void
  } }
  readonly slots: {
    inject(name: string, install: () => unknown): void
    register(options: Record<string, unknown>, component: unknown): unknown
  }
  effect(install: () => (() => void), label?: string): void
}

interface SessionSelectionSnapshot {
  readonly byId: Readonly<Record<string, {
    readonly id: string
    readonly retainedBy: Readonly<{ readonly mainView?: number }>
  }>>
}

function selectedSessionId(state: SessionSelectionSnapshot): string | undefined {
  const selected = Object.values(state.byId).filter(session => (session.retainedBy.mainView ?? 0) > 0)
  return selected.length === 1 ? selected[0]!.id : undefined
}

const EMPTY_SESSION_SELECTION: SessionSelectionSnapshot = { byId: {} }

function currentSessionId(context: Run2skillClientContext): string | undefined {
  const snapshot = context.sessions?.list.getSnapshot()
  return snapshot === undefined ? undefined : selectedSessionId(snapshot)
}

function workspaceFor(context: Run2skillClientContext, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined
  return context.workspaces.list.getSnapshot().items
    .find(workspace => workspace.sessionIds?.includes(sessionId))?.workspaceId
}

export async function applyRun2skillClient(context: Run2skillClientContext): Promise<TypertDisposer> {
  const mounted = await createRun2skillRemoteCaller(context.remote, context)
  const controller = new RetrievalSettingsController(
    context.configForms.get<Partial<RetrievalSettings>>('run2skill'),
  )
  const callReview: ProposalReviewCall = mounted.call
  const callAttention: AttentionCall = async (payload, signal) => await mounted.call('attention', payload, signal)
  const callActivity: RecentSkillActivityCall = async (payload, signal) => await mounted.call(
    'recent-activity/list', payload, signal,
  )
  const callRecallTelemetry: RecallTelemetryCall = async (payload, signal) => await mounted.call(
    'recall-telemetry/list', payload, signal,
  )
  const callModelCatalog: ModelCatalogCall = async (
    payload: { readonly apiVersion: 1 },
    signal: AbortSignal,
  ) => await mounted.call('model-catalog/list', payload, signal)
  const callDetectionRoutes: DetectionRoutesCall = async (
    payload: { readonly apiVersion: 1 },
    signal: AbortSignal,
  ) => await mounted.call('detection-routes/get', payload, signal)
  const saveDetectionRoutes: SaveDetectionRoutesCall = async (
    payload: {
      readonly apiVersion: 1
      readonly candidates: readonly { readonly provider: string; readonly model: string }[]
    },
    signal: AbortSignal,
  ) => await mounted.call('detection-routes/set', payload, signal)
  const callLearningStatus: LearningStatusCall = mounted.call
  const callConsolidation: ConsolidationCall = mounted.call
  const callPurge: PurgeCall = mounted.call
  const purgeController = new PurgeSettingsController(callPurge, () => (
    workspaceFor(context, currentSessionId(context))
  ))
  context.effect(() => {
    const disposeStyle = acquireRun2skillStyle()
    return () => {
      controller.dispose()
      purgeController.dispose()
      disposeStyle()
    }
  }, 'run2skill: native plugin detail surface')

  /**
   * 插件详情页与左侧栏面板渲染同一套内容，参数在这里构造一次，避免两处漂移。
   * workspaceId / sessionId 只在解析出来时才带上：宿主 props 是 exactOptionalPropertyTypes。
   */
  const pageProps = () => {
    const sessionId = currentSessionId(context)
    const workspaceId = workspaceFor(context, sessionId)
    return {
      controller,
      purgeController,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(sessionId === undefined ? {} : { sessionId }),
      callAttention,
      callReview,
      callActivity,
      callRecallTelemetry,
      callModelCatalog,
      callDetectionRoutes,
      saveDetectionRoutes,
      callLearningStatus,
      callConsolidation,
    }
  }

  /**
   * 左侧栏 main 槽位不走宿主的 inject，拿不到 GlobalStandardProps 里的
   * useSessions / useWorkspaces，只有 plugins.bundle.config 那条路径才有。
   * 于是侧栏面板只能读到注册那一刻的静态快照：currentScope 退化成 USER_ONLY，
   * 后端按 scope conflict 拒绝，六个区全空。这里自己订一份，两条路径行为一致。
   *
   * 还有一层：把主视图从会话切到本面板时，宿主可能让会话释放 mainView 保留，
   * selectedSessionId 会瞬间变成 undefined。所以记住最后一次真实选中的会话，
   * 当前没有选中时用它兜底，避免面板一打开就空。
   */
  let lastSelectedSessionId: string | undefined
  const sessionsList = context.sessions?.list
  const workspaceList = context.workspaces.list
  const subscribeSessions = (listener: () => void): (() => void) =>
    sessionsList?.subscribe?.(listener) ?? (() => {})
  const readSessions = (): SessionSelectionSnapshot =>
    sessionsList?.getSnapshot() ?? EMPTY_SESSION_SELECTION
  const subscribeWorkspaces = (listener: () => void): (() => void) =>
    workspaceList.subscribe?.(listener) ?? (() => {})
  const readWorkspaces = () => workspaceList.getSnapshot()
  const stickySessions = (state: SessionSelectionSnapshot): SessionSelectionSnapshot => {
    const live = selectedSessionId(state)
    if (live !== undefined) {
      lastSelectedSessionId = live
      return state
    }
    if (lastSelectedSessionId === undefined) return state
    return {
      byId: {
        ...state.byId,
        [lastSelectedSessionId]: { id: lastSelectedSessionId, retainedBy: { mainView: 1 } },
      },
    }
  }
  const usePanelSessions = <T,>(selector: (state: SessionSelectionSnapshot) => T): T =>
    selector(stickySessions(useSyncExternalStore(subscribeSessions, readSessions, readSessions)))
  const usePanelWorkspaces = <T,>(selector: (state: ReturnType<typeof readWorkspaces>) => T): T =>
    selector(useSyncExternalStore(subscribeWorkspaces, readWorkspaces, readWorkspaces))
  const panelProps = () => ({
    ...pageProps(),
    useSessions: usePanelSessions,
    useWorkspaces: usePanelWorkspaces,
  })

  context.slots.inject('plugins.bundle.config', () => context.slots.register({
    name: 'plugins.bundle.config',
    key: '@duma520/dsh-run2skill',
    inject: pageProps,
  }, Run2skillSettingsPage))

  // 左侧栏「技能沉淀」入口 + main 面板 + 插件详情页按钮；失败只丢入口，不影响设置页。
  context.effect(
    () => installRun2skillPanel(context.inject, () => createElement(Run2skillSettingsPage, panelProps())),
    'run2skill: 左侧栏面板入口',
  )

  context.slots.inject('conversation.session.header.actions', () => context.slots.register({
    name: 'conversation.session.header.actions',
    id: 'run2skill-attention',
    order: 30,
    inject: () => ({
      callAttention,
    }),
  }, function HeaderAttention(props: {
    readonly sessionId: string
    readonly callAttention: AttentionCall
    readonly useWorkspaces: <T>(selector: (state: {
      readonly items: readonly { readonly workspaceId: string; readonly sessionIds?: readonly string[] }[]
    }) => T) => T
  }) {
    const workspaceId = props.useWorkspaces(state => state.items
      .find(workspace => workspace.sessionIds?.includes(props.sessionId))?.workspaceId)
    return createElement(Run2skillAttentionToast, {
      sessionId: props.sessionId,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      callAttention: props.callAttention,
    })
  }))
  return mounted.dispose
}
