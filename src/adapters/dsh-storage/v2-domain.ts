import {
  ExperienceIntentV2Schema,
  GlobalV2Schema,
  LegacyItemV2Schema,
  ProposalLineageV2Schema,
  SessionBatchV2Schema,
  TurnObservationV2Schema,
  type GlobalV2,
  deriveProposalCatalogGenesisAnchorV2,
} from '../../domain/v2/index.js'
import type { Run2skillTable } from './types.js'
import type { Run2skillV2Domain } from './v2-types.js'
import type { Run2skillStorageContext } from './types.js'

/**
 * Windows 上外部进程（杀毒扫描 / 索引 / 备份读）短暂占用替换目标时，rename 会返回
 * EPERM/EBUSY/EACCES；宿主底层原子写只做约 1 秒的短重试，超过后异常会冒到插件里，
 * 打断恢复扫描或静默整理。这里在域写入边界再做一轮更长的退避重试（累计约 8 秒）。
 * 只对瞬时文件错误重试，逻辑/校验错误立即抛出。
 */
const TRANSIENT_STORAGE_WRITE_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1600, 2400, 2400]

export function isTransientStorageWriteError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6; depth += 1) {
    if (current === null || typeof current !== 'object') return false
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && (code === 'EACCES' || code === 'EBUSY' || code === 'EPERM')) return true
    const message = (current as { message?: unknown }).message
    if (typeof message === 'string' && /\b(EPERM|EBUSY|EACCES)\b/.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export async function retryTransientStorageWrite<T>(
  operation: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!isTransientStorageWriteError(error) || attempt >= TRANSIENT_STORAGE_WRITE_DELAYS_MS.length) throw error
      await sleep(TRANSIENT_STORAGE_WRITE_DELAYS_MS[attempt] ?? 0)
    }
  }
}

function wrapV2Table<K extends string, V>(table: Run2skillTable<K, V>): Run2skillTable<K, V> {
  return {
    get: key => table.get(key),
    entries: () => table.entries(),
    keys: () => table.keys(),
    get size() { return table.size },
    put: (key, value) => retryTransientStorageWrite(() => table.put(key, value)),
    delete: key => retryTransientStorageWrite(() => table.delete(key)),
    // 不重放原生 update：若内存已改而写盘失败，重放会把非幂等 transform（如 revision+1、
    // 状态前置校验）再跑一遍。先同步读-算，再对 put 做重试，语义与单线程下的原子更新一致。
    update: (key, transform) => {
      const current = table.get(key)
      if (current === undefined) return table.update(key, transform)
      const next = transform(current)
      return retryTransientStorageWrite(async () => {
        await table.put(key, next)
        return next
      })
    },
  }
}

function withTransientWriteRetry(domain: Run2skillV2Domain): Run2skillV2Domain {
  const wrapped = {
    name: domain.name,
    global: {
      get: () => domain.global.get(),
      set: (value: Parameters<Run2skillV2Domain['global']['set']>[0]) => retryTransientStorageWrite(() => domain.global.set(value)),
    },
    table: (name: Parameters<Run2skillV2Domain['table']>[0]) => {
      const table = (domain as unknown as { table(tableName: string): Run2skillTable<string, unknown> }).table(name)
      return wrapV2Table(table)
    },
    close: () => domain.close(),
  }
  return wrapped as unknown as Run2skillV2Domain
}

export const RUN2SKILL_V2_SCHEMA_CONTRACT = Object.freeze({
  domainName: 'run2skill_v2',
  domainVersion: 1,
  globalSchemaVersion: 1,
  recordSchemaVersion: 1,
  sourceDomainName: 'run2skill_v1',
  sourceDomainVersion: 2,
} as const)

export function createInitialGlobalV2(): GlobalV2 {
  return {
    schemaVersion: 1,
    migration: {
      schemaVersion: 1,
      phase: 'NOT_STARTED',
      source: {
        domainName: 'run2skill_v1',
        domainVersion: 2,
        globalSchemaVersion: 1,
      },
    },
    sessions: {},
    behaviorSignatureIndex: {},
    proposalCatalogEpoch: 0,
    proposalCatalogLastMutation: deriveProposalCatalogGenesisAnchorV2(),
  }
}

export const run2skillV2DomainSpec = {
  name: RUN2SKILL_V2_SCHEMA_CONTRACT.domainName,
  version: RUN2SKILL_V2_SCHEMA_CONTRACT.domainVersion,
  global: {
    schema: GlobalV2Schema,
    initial: createInitialGlobalV2(),
  },
  tables: {
    turn_observations: { valueSchema: TurnObservationV2Schema },
    session_batches: { valueSchema: SessionBatchV2Schema },
    experience_intents: { valueSchema: ExperienceIntentV2Schema },
    proposal_lineages: { valueSchema: ProposalLineageV2Schema },
    legacy_items: { valueSchema: LegacyItemV2Schema },
  },
} as const

export async function openRun2skillV2Domain(context: Run2skillStorageContext): Promise<Run2skillV2Domain> {
  const domain = await context.storageDomain.open(run2skillV2DomainSpec)
  if (domain.name !== run2skillV2DomainSpec.name) throw new Error('run2skill v2 domain name mismatch')
  return withTransientWriteRetry(domain as Run2skillV2Domain)
}
