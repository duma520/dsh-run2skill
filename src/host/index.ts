import {
  DshSessionGapReader,
  DshSessionPersistenceAdapter,
} from '../adapters/dsh-session/gap-reader.js'
import {
  RestrictedLearningClient,
  type DshLlmPort,
} from '../adapters/dsh-llm/restricted-learning-client.js'
import {
  ExactAgentScopeRegistry,
  type AgentScopeProjection,
} from '../adapters/dsh-skills/exact-agent-scope.js'
import {
  DshSkillCatalogAdapter,
  type DshSkillRegistryPort,
} from '../adapters/dsh-skills/skill-catalog.js'
import { LearningWorkItemStore } from '../adapters/dsh-storage/learning-work-item-store.js'
import {
  openLearningDiagnosticDomain,
  type LearningDiagnosticDomain,
} from '../adapters/dsh-storage/learning-diagnostic-domain.js'
import { LearningDiagnosticStore } from '../adapters/dsh-storage/learning-diagnostic-store.js'
import { classifySessionRoot } from '../adapters/dsh-session/observation.js'
import { mapWithConcurrency } from '../adapters/bounded-concurrency.js'
import type {
  DshSessionEvent,
  DshSessionHeader,
  DshSessionPersistencePort,
  TurnIngressCandidate,
} from '../adapters/dsh-session/types.js'
import type { DshContextFileSystemTarget } from '../adapters/dsh-filesystem/context-filesystem.js'
import { SessionCoordinateIngress } from '../adapters/dsh-session/ingress.js'
import {
  createObserveSummaryRpcHandler,
  type ObserveSummaryRpcHandler,
} from '../adapters/dsh-connection/observe-summary-rpc.js'
import { Run2skillRemoteService } from '../adapters/dsh-remote/service.js'
import type { Context } from '@deepseek-ai/cordis'
import { createPurgeRpcHandler } from '../adapters/dsh-connection/purge-rpc.js'
import { projectRuntimeAttention } from '../adapters/dsh-connection/attention-rpc.js'
import { createRecallTelemetryRpcHandler } from '../adapters/dsh-connection/recall-telemetry-rpc.js'
import { createModelCatalogRpcHandler } from '../adapters/dsh-connection/model-catalog-rpc.js'
import { createV2RecentSkillActivityRpcHandler } from '../adapters/dsh-connection/v2-recent-skill-activity-rpc.js'
import { createV2LearningStatusRpcHandler } from '../adapters/dsh-connection/v2-learning-status-rpc.js'
import { createV2ConsolidationRpcHandler } from '../adapters/dsh-connection/v2-consolidation-rpc.js'
import { createV2ProjectSummaryRpcHandler } from '../adapters/dsh-connection/v2-project-summary-rpc.js'
import { createV2ProposalRpcHandler } from '../adapters/dsh-connection/v2-proposal-rpc.js'
import { V2CurrentScopeAuthorizer } from '../adapters/dsh-connection/v2-current-scope-authorizer.js'
import { openRun2skillDomain } from '../adapters/dsh-storage/domain.js'
import { DurableCaptureStore } from '../adapters/dsh-storage/durable-capture-store.js'
import type { Run2skillDomain, Run2skillStorageContext } from '../adapters/dsh-storage/types.js'
import { openRun2skillV2Domain } from '../adapters/dsh-storage/v2-domain.js'
import type { Run2skillV2Domain } from '../adapters/dsh-storage/v2-types.js'
import { DshWorkspaceBindingResolver, type DshWorkspaceRegistryPort } from '../adapters/dsh-workspace/binding.js'
import { BoundedGapScanner } from '../application/capture/bounded-gap-scanner.js'
import { DurableCaptureCoordinator } from '../application/capture/durable-capture-coordinator.js'
import { IncompleteCaptureRetrier } from '../application/capture/incomplete-capture-retrier.js'
import {
  RecoveryLifecycle,
  type RecoveryRuntime,
  type RecoveryRuntimeFactory,
} from '../application/capture/recovery-lifecycle.js'
import { RuntimeNotices } from '../application/capture/runtime-notices.js'
import { countIntentsV1 } from '../application/detection/project-learning.js'
import { TurnCaptureProcessor } from '../application/capture/turn-capture-processor.js'
import { WriteBehindCheckpoint } from '../application/capture/write-behind-checkpoint.js'
import {
  LearningScheduler,
  LearningWorker,
  type LearningSkillView,
} from '../application/learn/index.js'
import { ObserveSummaryV1Schema, type ObserveSummaryV1 } from '../domain/observe/observe-summary.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../domain/observe/signal-key.js'
import { normalize, resolve, sep } from 'node:path'
import { NodePublicationFactsAdapter } from '../adapters/dsh-publication/publication-facts.js'
import { C5PublicationFileSystemAdapter } from '../adapters/dsh-publication/publication-filesystem.js'
import { PublicationSagaStore } from '../adapters/dsh-storage/publication-saga-store.js'
import { ProposalReviewStore } from '../adapters/dsh-storage/proposal-review-store.js'
import { ProposalSnapshotBuilder } from '../application/curation/index.js'
import {
  ApprovalPublicationSaga,
  ApprovedProposalRevalidator,
  PublicationScheduler,
} from '../application/publication/index.js'
import { DshPublicationReadbackAdapter } from '../adapters/dsh-skills/publication-readback.js'
import {
  StockDshRootContractResolver,
  StockSkillRuntimeConfigurationCache,
  hasUnchangedSessionDirectory,
  STOCK_PRESET_COMPOSITION_DIGESTS,
  deriveStockResolutionContractDigest,
  resolveStockSkillRuntimeConfiguration,
  type StockSkillRuntimeConfiguration,
  type StockWorkspaceContractBinding,
} from '../adapters/dsh-skills/stock-root-contract.js'
import { stockColdPresetMounts, stockPresetMounts } from '../adapters/dsh-skills/stock-preset-mount.js'
import {
  acquireStockColdPreset,
  currentStockPresetMount,
  type StockColdPresetRegistry,
} from '../adapters/dsh-skills/stock-cold-preset.js'
import type { CaptureWorkItemV1 } from '../domain/observe/schemas.js'
import type { AutomaticLearningPolicyPort } from '../application/automatic-learning-policy.js'
import { PurgeVisibility } from '../adapters/dsh-storage/purge-visibility.js'
import {
  PurgeError,
  PurgeService,
  type PurgeScopeResolver,
} from '../application/purge/index.js'
import { HostMutationGate } from '../application/host-mutation-gate.js'
import type { PurgeScopeBindingV1 } from '../domain/purge/index.js'
import { DshV2ProductionRuntime } from './v2-production-runtime.js'
import {
  detectionRoute,
  retrievalSettings,
  RetrievalSettingsSchema,
  type DetectionRoute,
  type RetrievalConfig,
} from '../adapters/dsh-settings/retrieval.js'
import { PersistentVectorCache, type RetrievalStorageContext } from '../adapters/dsh-storage/retrieval-domain.js'
import { RoutePreferenceStore } from '../adapters/dsh-storage/route-preference-domain.js'
import { routePreferenceToRoutes } from '../domain/retrieval/route-preference.js'
import { createDetectionRoutesRpcHandler } from '../adapters/dsh-connection/detection-routes-rpc.js'
import { attachFileLog } from '../adapters/dsh-logging/file-log.js'
import type { AttachedFileLog } from '../adapters/dsh-logging/file-log.js'
import { identifyGeneration } from '../adapters/dsh-logging/plugin-generation.js'
import { projectRuntimeGeneration } from '../adapters/dsh-connection/attention-rpc.js'

export {
  PublicationConflict,
  createBundle,
  finalizeTransaction,
  mergeBundle,
  preparePublicationRoot,
  recoverTransaction,
} from '../adapters/dsh-publication/filesystem-cas.mjs'
export { PublicationTargetSingleFlight } from '../adapters/dsh-publication/target-single-flight.js'
export * from '../application/publication/index.js'

export const name = 'run2skill'
export const Config = RetrievalSettingsSchema
/**
 * How often the generation self-check may re-read the plugin entry from disk.
 * The settings page polls attention every 10s; probing at that rate would touch
 * the filesystem on every poll for no benefit, so it is throttled well above it.
 */
const GENERATION_REFRESH_MS = 60_000
export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'storageDomain',
  'workspaceRegistry',
  'llm',
  'skills',
  'agentPresets',
  'fs',
] as const

interface DshSessionProjection {
  readonly header: DshSessionHeader
}

type Run2skillAgent = object & AgentScopeProjection & Parameters<typeof resolveStockSkillRuntimeConfiguration>[1]

type Run2skillAgentPresets = StockColdPresetRegistry

function exactAgentFileSystem(agent: Run2skillAgent): unknown {
  try {
    return agent.ctx.get?.('fs')
  } catch {
    return undefined
  }
}

interface AgentPreStepPayload {
  readonly agent: Run2skillAgent
  readonly step: number
  /**
   * Which Turn this step belongs to. Host increments it per Turn; `step` restarts at 1
   * inside every Turn, so on its own it cannot tell two Turns apart.
   */
  readonly turn: number
}

interface AgentDisposedPayload {
  readonly agent: Run2skillAgent
}

export interface Run2skillHostContext extends Run2skillStorageContext {
  readonly agents: unknown
  readonly sessions: unknown
  readonly sessionPersistence: DshSessionPersistencePort
  readonly workspaceRegistry: DshWorkspaceRegistryPort
  readonly llm: DshLlmPort
  readonly skills: DshSkillRegistryPort<LearningSkillView<Run2skillAgent>>
  readonly agentPresets: Run2skillAgentPresets
  /** Host-plane DSH filesystem used by the supported web presets. */
  readonly fs: unknown
  on(
    event: string,
    listener: (...args: never[]) => unknown,
  ): void
  emit(
    event: 'fs/observed',
    target: DshContextFileSystemTarget,
    observation: { readonly kind: 'present'; readonly version: string },
    actor: { readonly name: 'write' },
  ): void
}

/**
 * How many Historical Session logs recovery reads at once.
 *
 * Deciding whether a Root Session is dormant means asking "did it ever change its
 * working directory", which requires reading the log. Those reads share nothing, so
 * a queue of one only ever waited; on this machine 71 logs / 187 MB took ~7s each.
 * Four is a deliberate ceiling rather than "all of them": the work is zstd
 * decompression, which contends for CPU, and unbounded parallel only recovered
 * 1.68x over serial while spiking memory.
 */
const HYDRATE_READ_CONCURRENCY = 4

function candidateKey(candidate: TurnIngressCandidate): string {
  return JSON.stringify([
    candidate.header.id,
    candidate.header.createdAt,
    candidate.header.cwd ?? null,
    candidate.turn,
    candidate.turnEndSeq,
  ])
}

export class Run2skillRuntimeFactory implements RecoveryRuntimeFactory {
  currentDomain: Run2skillDomain | undefined
  currentScheduler: LearningScheduler | undefined
  currentPublicationScheduler: PublicationScheduler | undefined
  currentPurgeService: PurgeService | undefined
  currentDiagnosticStore: LearningDiagnosticStore | undefined
  readonly #stockRootResolver = new StockDshRootContractResolver()
  readonly #stockConfigurations: StockSkillRuntimeConfigurationCache<Run2skillAgent>

  constructor(
    private readonly context: Run2skillHostContext,
    private readonly notices: RuntimeNotices,
    private readonly scopes: ExactAgentScopeRegistry<Run2skillAgent>,
    private readonly automaticLearning: AutomaticLearningPolicyPort,
    private readonly mutationGate: HostMutationGate,
  ) {
    this.#stockConfigurations = new StockSkillRuntimeConfigurationCache<Run2skillAgent>(
      async agent => await resolveStockSkillRuntimeConfiguration(stockPresetMounts, agent, STOCK_PRESET_COMPOSITION_DIGESTS.standard),
    )
  }

  wakeLearning(): void {
    this.currentScheduler?.wake()
  }

  wakePublication(): void {
    this.currentPublicationScheduler?.wake()
  }

  wakeCuration(): void {
    this.currentCurationWake?.()
  }

  async captureRootConfiguration(agent: Run2skillAgent): Promise<void> {
    await this.#stockConfigurations.capture(agent)
  }

  releaseRootConfiguration(agent: Run2skillAgent): void {
    this.#stockConfigurations.release(agent)
  }

  currentCurationWake: (() => void) | undefined

  async resolvePurgeScope(
    scope: 'PROJECT' | 'USER',
    workspaceId?: string,
  ): Promise<PurgeScopeBindingV1> {
    if (scope === 'USER') return { scope: 'USER' }
    if (workspaceId === undefined || this.context.workspaceRegistry.get === undefined) {
      throw new PurgeError('PURGE_SCOPE_UNAVAILABLE')
    }
    const workspace = this.context.workspaceRegistry.get(workspaceId)
    if (
      workspace === undefined
      || workspace.id !== workspaceId
      || (workspace.status !== undefined && await workspace.status() !== 'ok')
    ) throw new PurgeError('PURGE_SCOPE_UNAVAILABLE')
    const agentScope = this.scopes.resolveUniqueCwd(workspace.path)
    if (agentScope.status !== 'AVAILABLE') throw new PurgeError('PURGE_SCOPE_UNAVAILABLE')
    const configuration = this.#stockConfigurations.get(agentScope.agent)
    if (configuration === undefined) throw new PurgeError('PURGE_SCOPE_UNAVAILABLE')
    const root = this.#stockRootResolver.resolve({
      scope: 'PROJECT',
      workspaceBinding: { workspaceId, canonicalPath: workspace.path },
      configuration,
    })
    if (root.status !== 'SUPPORTED') throw new PurgeError('PURGE_SCOPE_UNAVAILABLE')
    return {
      scope: 'PROJECT',
      workspaceId,
      canonicalWorkspacePath: workspace.path,
      workspaceObservedAt: new Date().toISOString(),
      canonicalRootPath: root.declaredRootPath,
      rootContractVersion: 'stock-dsh-web-default-roots-v1',
      resolverVersion: 'stock-root-resolver-v2',
      resolutionContractDigest: deriveStockResolutionContractDigest(root, {
        kind: 'WORKSPACE', workspaceId, canonicalPath: workspace.path,
      }),
    }
  }

  async open(): Promise<RecoveryRuntime> {
    const domain = await openRun2skillDomain(this.context)
    let diagnosticDomain: LearningDiagnosticDomain | undefined
    let diagnosticStore: LearningDiagnosticStore | undefined
    let v2Domain: Run2skillV2Domain | undefined
    this.currentDomain = domain
    try {
      try {
        diagnosticDomain = await openLearningDiagnosticDomain(this.context)
        diagnosticStore = new LearningDiagnosticStore(
          domain,
          diagnosticDomain,
          operation => this.mutationGate.run(operation),
        )
        this.currentDiagnosticStore = diagnosticStore
        try {
          await diagnosticStore.cleanupOrphans()
          await diagnosticStore.verifyReady()
        } catch {
          this.notices.record({ healthCode: 'LEARNING_DIAGNOSTIC_UNAVAILABLE', sessionId: 'global' })
        }
      } catch {
        this.notices.record({ healthCode: 'LEARNING_DIAGNOSTIC_UNAVAILABLE', sessionId: 'global' })
        try {
          await diagnosticDomain?.close()
        } catch {
          // The main domain remains authoritative and can still start safely.
        }
        diagnosticDomain = undefined
        diagnosticStore = undefined
        this.currentDiagnosticStore = undefined
      }
      try {
        v2Domain = await openRun2skillV2Domain(this.context)
      } catch {
        v2Domain = undefined
      }
      const checkpoint = new WriteBehindCheckpoint(domain, {
        runMutation: operation => this.mutationGate.run(operation),
      })
      const reader = new DshSessionGapReader(this.context.sessionPersistence)
      const visibility = new PurgeVisibility(domain)
      const store = new DurableCaptureStore(
        domain,
        undefined,
        visibility,
        operation => this.mutationGate.run(operation),
      )
      const learningStore = new LearningWorkItemStore(
        domain,
        undefined,
        visibility,
        operation => this.mutationGate.run(operation),
      )
      const skillCatalog = new DshSkillCatalogAdapter(this.context.skills)
      const workspaceResolver = new DshWorkspaceBindingResolver(this.context.workspaceRegistry)
      const publicationAbort = new AbortController()
      const publicationView = (item: CaptureWorkItemV1): LearningSkillView<Run2skillAgent> | undefined => {
        let scope = this.scopes.resolve(item)
        if (
          scope.status === 'UNAVAILABLE'
          && item.review?.reviewDecision === 'APPROVED'
          && item.review.proposal.workspaceBinding !== undefined
          && item.review.proposal.actionBinding.kind !== 'DISCARD'
        ) {
          const approved = item.review.proposal
          const workspaceBinding = approved.workspaceBinding
          const actionBinding = approved.actionBinding
          if (workspaceBinding === undefined || actionBinding.kind === 'DISCARD') return undefined
          const recovered = this.scopes.resolveUniqueCwd(workspaceBinding.canonicalPath)
          if (recovered.status === 'AVAILABLE') {
            const configuration = this.#stockConfigurations.get(recovered.agent)
            const currentRoot = configuration === undefined
              ? undefined
              : this.#stockRootResolver.resolve({
                  scope: approved.persistenceScope,
                  workspaceBinding,
                  configuration,
                })
            const identity = approved.persistenceScope === 'PROJECT'
              ? {
                  kind: 'WORKSPACE' as const,
                  workspaceId: workspaceBinding.workspaceId,
                  canonicalPath: workspaceBinding.canonicalPath,
                }
              : approved.dshHomeBinding === undefined
                ? undefined
                : {
                    kind: 'DSH_HOME' as const,
                    resolutionKind: approved.dshHomeBinding.resolutionKind,
                    canonicalPath: approved.dshHomeBinding.canonicalPath,
                    identityDigest: approved.dshHomeBinding.identityDigest,
                  }
            const currentDigest = currentRoot?.status === 'SUPPORTED' && identity !== undefined
              ? deriveStockResolutionContractDigest(currentRoot, identity)
              : undefined
            if (currentDigest === actionBinding.rootBinding.resolutionContractDigest) scope = recovered
          }
        }
        return scope.status === 'UNAVAILABLE'
          ? undefined
          : {
              ...(scope.cwd === undefined ? {} : { cwd: scope.cwd }),
              scope: scope.agent,
              signal: publicationAbort.signal,
            }
      }
      const publicationFacts = new NodePublicationFactsAdapter()
      const rootContract = {
        resolve: async (input: {
          readonly scope: 'PROJECT' | 'USER'
          readonly workspaceBinding?: { readonly workspaceId: string; readonly canonicalPath: string } | undefined
          readonly view: LearningSkillView<Run2skillAgent>
        }) => {
          const configuration = this.#stockConfigurations.get(input.view.scope)
          if (configuration === undefined) {
            return { status: 'UNSUPPORTED' as const, code: 'ROOT_CONTRACT_UNSUPPORTED' as const }
          }
          return this.#stockRootResolver.resolve({
            scope: input.scope,
            ...(input.workspaceBinding === undefined ? {} : { workspaceBinding: input.workspaceBinding }),
            configuration,
          })
        },
        deriveResolutionContractDigest: deriveStockResolutionContractDigest,
      }
      const proposalBuilder = new ProposalSnapshotBuilder(
        skillCatalog,
        publicationFacts,
        workspaceResolver,
        { rootContract },
      )
      const proposalReviewStore = new ProposalReviewStore(domain, undefined, visibility)
      const stageLearned = async (item: CaptureWorkItemV1): Promise<void> => {
        const view = publicationView(item)
        if (view === undefined) return
        const built = await proposalBuilder.build(item, view)
        if (built.status !== 'READY') {
          this.notices.record({
            healthCode: `CURATION_${built.failureCode}`,
            sessionId: item.signalKey.rootSessionId,
            turnEndSeq: item.signalKey.turnEndSeq,
          })
          return
        }
        await this.mutationGate.run(async () => await proposalReviewStore.stage(
          item.workItemId,
          item.revision,
          built.proposal,
        ))
      }
      let staging = Promise.resolve()
      this.currentCurationWake = () => {
        staging = staging.then(async () => {
          for (const [, item] of domain.table('work_items').entries()) {
            if (visibility.workItemVisible(item) && item.processingState === 'LEARNED') await stageLearned(item)
          }
        }).catch(() => {
          this.notices.record({ healthCode: 'CURATION_STAGE_FAILED', sessionId: 'global' })
        })
      }
      const publicationStore = new PublicationSagaStore(domain, undefined, visibility)
      const publicationSaga = new ApprovalPublicationSaga({
        store: publicationStore,
        revalidation: new ApprovedProposalRevalidator(proposalBuilder, publicationView),
        fileSystem: new C5PublicationFileSystemAdapter({
          verifyParity: async (binding, canonicalRoot, item) => {
            const view = publicationView(item)
            if (view === undefined) return false
            const revalidated = await proposalBuilder.revalidateApproved(item, view)
            if (revalidated.status !== 'READY') return false
            const current = revalidated.proposal.actionBinding
            return current.kind !== 'DISCARD'
              && current.rootBinding.resolutionContractDigest === binding.resolutionContractDigest
              && sameHostPath(current.rootBinding.declaredRootPath, binding.declaredRootPath)
              && sameHostPath(canonicalRoot, binding.declaredRootPath)
          },
        }),
        readback: new DshPublicationReadbackAdapter(skillCatalog, publicationView, {
          refreshView: view => view.cwd === undefined
            ? view
            : { ...view, cwd: view.cwd.endsWith(sep) ? `${view.cwd}.${sep}` : `${view.cwd}${sep}` },
        }),
      })
      const publicationScheduler = new PublicationScheduler({
        store: publicationStore,
        worker: {
          run: workItemId => this.mutationGate.run(async () => await publicationSaga.run(workItemId)),
        },
        eligible: item => publicationView(item) !== undefined,
        onError: () => {
          this.notices.record({ healthCode: 'PUBLICATION_WORKER_FAILED', sessionId: 'global' })
        },
      })
      this.currentPublicationScheduler = publicationScheduler
      const worker = new LearningWorker({
        store: learningStore,
        sessionReader: reader,
        scopes: this.scopes,
        skills: skillCatalog,
        client: new RestrictedLearningClient(this.context.llm),
        notices: this.notices,
        ...(diagnosticStore === undefined ? {} : { diagnostics: diagnosticStore }),
        onCompleted: stageLearned,
      })
      const scheduler = new LearningScheduler({
        store: learningStore,
        worker,
        policy: this.automaticLearning,
        notices: this.notices,
      })
      this.currentScheduler = scheduler
      const scopeResolver: PurgeScopeResolver = {
        resolve: async (scope, workspaceId) => await this.resolvePurgeScope(scope, workspaceId),
      }
      const purgeDiagnostics = diagnosticStore
      const purgeService = new PurgeService(domain, scopeResolver, {
        ...(v2Domain === undefined ? {} : { v2Domain }),
        assertDeletionReady: async () => {
          if (purgeDiagnostics === undefined) {
            throw new Error('Learning diagnostic sidecar unavailable')
          }
          await purgeDiagnostics.verifyReady()
        },
        ...(purgeDiagnostics === undefined
          ? {}
          : {
              beforeDeleteWorkItem: async (id: string) => {
                await purgeDiagnostics.deleteWorkItemWithinMutation(id)
              },
              beforeDeleteAll: async () => {
                await purgeDiagnostics.deleteAllWithinMutation()
              },
            }),
        onHidden: () => {
          scheduler.abortMatching(item => !visibility.workItemVisible(item))
          scheduler.wake()
          this.currentCurationWake?.()
        },
      })
      this.currentPurgeService = purgeService
      const coordinator = new DurableCaptureCoordinator(store, checkpoint, this.notices)
      const processor = new TurnCaptureProcessor(
        coordinator,
        this.notices,
        workspaceResolver,
        this.automaticLearning,
      )
      const scanner = new BoundedGapScanner(reader, checkpoint, processor, this.notices)
      const incompleteRetrier = new IncompleteCaptureRetrier(
        reader,
        store,
        checkpoint,
        processor,
        this.notices,
      )
      await incompleteRetrier.retryBatch()
      const checkpointTimer = setInterval(() => {
        void checkpoint.flushIfDue().catch(() => {
          this.notices.record({ healthCode: 'CHECKPOINT_WRITE_FAILED', sessionId: 'global' })
        })
        void incompleteRetrier.retryBatch().then((result) => {
          if (result.resolved > 0) scheduler.wake()
        }).catch(() => {
          this.notices.record({ healthCode: 'WORK_ITEM_WRITE_FAILED', sessionId: 'global' })
        })
      }, 30_000)

      let closed = false
      const runtime: RecoveryRuntime = {
        scanner,
        processCandidate: async (candidate) => {
          const root = classifySessionRoot(candidate.header)
          if (root.status === 'CHILD') return
          if (root.status === 'UNAVAILABLE') {
            this.notices.record({
              healthCode: root.healthCode,
              sessionId: candidate.header.id || 'global',
              turnEndSeq: candidate.turnEndSeq,
            })
            return
          }
          const lifecycleKey = deriveSessionLifecycleKey({
            rootSessionId: candidate.header.id,
            sessionCreatedAt: candidate.header.createdAt,
            sessionCwdDigest: deriveSessionCwdDigest(candidate.header.cwd),
          })
          let current = checkpoint.snapshot().sessions[lifecycleKey]
          if (current === undefined) {
            if (candidate.turnStartSeq === undefined) throw new Error('TURN_BOUNDARY_INCOMPLETE')
            await checkpoint.activate([{
              rootSessionId: candidate.header.id,
              sessionCreatedAt: candidate.header.createdAt,
              sessionCwdDigest: deriveSessionCwdDigest(candidate.header.cwd),
              triggerPolicyVersion: 'cheap-trigger-v1',
              activationFenceSeq: candidate.turnStartSeq,
              durableNextSeq: candidate.turnStartSeq,
              observedTailSeq: candidate.turnEndSeq,
            }])
            current = checkpoint.snapshot().sessions[lifecycleKey]
          }
          if (
            current === undefined
            || candidate.turnStartSeq === undefined
            || candidate.turnStartSeq < current.activationFenceSeq
          ) return
          const read = await reader.readFrom(candidate.header.id, 0)
          if (read.status === 'UNAVAILABLE') throw new Error(read.healthCode)
          const turnEnd = read.events.find((event) => (
            event.seq === candidate.turnEndSeq && event.type === 'turn/end'
          ))
          if (turnEnd === undefined) throw new Error('SESSION_LOG_UNAVAILABLE')
          const tail = read.events.at(-1)?.seq ?? 0
          await processor.processTurn({
            header: read.header,
            events: read.events,
            turnEndSeq: candidate.turnEndSeq,
            progress: {
              ...current,
              durableNextSeq: Math.max(current.durableNextSeq, candidate.turnEndSeq + 1),
              observedTailSeq: Math.max(current.observedTailSeq, tail),
              lastScannedAt: new Date().toISOString(),
            },
          })
          scheduler.wake()
        },
        close: async () => {
          if (closed) return
          closed = true
          clearInterval(checkpointTimer)
          if (this.currentScheduler === scheduler) this.currentScheduler = undefined
          if (this.currentPublicationScheduler === publicationScheduler) {
            this.currentPublicationScheduler = undefined
          }
          if (this.currentPurgeService === purgeService) this.currentPurgeService = undefined
          if (this.currentDiagnosticStore === diagnosticStore) this.currentDiagnosticStore = undefined
          publicationAbort.abort()
          if (this.currentDomain === domain) this.currentDomain = undefined
          if (this.currentCurationWake !== undefined) this.currentCurationWake = undefined
          try {
            await publicationScheduler.dispose()
          } finally {
            try {
              await scheduler.dispose()
            } finally {
              try {
                await v2Domain?.close()
              } finally {
                try {
                  await diagnosticDomain?.close()
                } finally {
                  await domain.close()
                }
              }
            }
          }
        },
      }
      try {
        await this.mutationGate.run(async () => await purgeService.recover())
      } catch {
        this.notices.record({ healthCode: 'PURGE_RECOVERY_FAILED', sessionId: 'global' })
      }
      await publicationScheduler.start()
      await scheduler.start()
      return runtime
    } catch (error) {
      this.currentScheduler = undefined
      this.currentPublicationScheduler = undefined
      this.currentPurgeService = undefined
      this.currentDiagnosticStore = undefined
      if (this.currentDomain === domain) this.currentDomain = undefined
      this.currentCurationWake = undefined
      try {
        await v2Domain?.close()
      } finally {
        try {
          await diagnosticDomain?.close()
        } finally {
          await domain.close()
        }
      }
      throw error
    }
  }
}

/**
 * Fresh v2 cutover factory. No v1 capture, learning, curation or publication
 * worker is constructed and old v1 cache is intentionally ignored.
 */
class Run2skillV2RuntimeFactory implements RecoveryRuntimeFactory {
  currentV2Domain: Run2skillV2Domain | undefined
  currentV2Runtime: DshV2ProductionRuntime<LearningSkillView<Run2skillAgent>> | undefined
  /**
   * 用户在设置页排的语义检测优先次序。
   *
   * 放在工厂上（而不是每个批次重新构造）是因为它要跨批次保持同一个打开的域句柄，
   * 但读值仍然是每批次现读的同步快照，所以改完下一批次立刻生效。
   */
  readonly routePreference: RoutePreferenceStore
  readonly #stockConfigurations: StockSkillRuntimeConfigurationCache<Run2skillAgent>
  readonly #workspaceBindings = new WeakMap<Run2skillAgent, {
    readonly workspaceId: string
    readonly canonicalPath: string
  }>()
  readonly #changedDirectorySessions = new Set<string>()
  readonly #dormantSessions = new Map<string, {
    readonly header: DshSessionHeader
    readonly scope: object
    readonly configuration: StockSkillRuntimeConfiguration
    readonly filesystem: unknown
    readonly workspaceBinding?: StockWorkspaceContractBinding | undefined
  }>()
  // Reading every historical Session log costs ~70s on this machine. open() runs
  // on each recovery attempt, so re-hydrating every time turned a single retry
  // loop into a permanent 70s-per-round re-scan. Keep the result: entries are
  // plain metadata and do not hold anything owned by the runtime that close()
  // releases.
  readonly #hydratedEntries = new Map<string, {
    readonly header: DshSessionHeader
    readonly scope: object
    readonly configuration: StockSkillRuntimeConfiguration
    readonly filesystem: unknown
    readonly workspaceBinding?: StockWorkspaceContractBinding | undefined
  }>()
  #hydratedOnce = false

  constructor(
    private readonly context: Run2skillHostContext,
    private readonly notices: RuntimeNotices,
    private readonly scopes: ExactAgentScopeRegistry<Run2skillAgent>,
    private readonly retrievalConfig: RetrievalConfig = {},
    /**
     * Plugin file log. Optional because the factory is also constructed in
     * tests that only exercise the runtime assembly.
     */
    private readonly log?: AttachedFileLog,
  ) {
    this.#stockConfigurations = new StockSkillRuntimeConfigurationCache<Run2skillAgent>(
      async agent => await resolveStockSkillRuntimeConfiguration(stockPresetMounts, agent, STOCK_PRESET_COMPOSITION_DIGESTS.standard),
    )
    this.routePreference = new RoutePreferenceStore(context)
  }

  wakeLearning(): void { this.currentV2Runtime?.pipeline.wake() }
  wakePublication(): void {}
  wakeCuration(): void {}

  async captureRootConfiguration(agent: Run2skillAgent): Promise<void> {
    const configuration = await this.#stockConfigurations.capture(agent)
    if (configuration === undefined) throw new Error('V2_ROOT_CONFIGURATION_UNAVAILABLE')
    const header = agent.session.header as DshSessionHeader
    const workspaceBinding = await this.#workspaceBinding(header.cwd)
    if (workspaceBinding === undefined) this.#workspaceBindings.delete(agent)
    else this.#workspaceBindings.set(agent, workspaceBinding)
    const presetId = configuration.presetId ?? header.agentPreset
    if (presetId === undefined) throw new Error('V2_SESSION_PRESET_UNAVAILABLE')
    const retained = await acquireStockColdPreset(
      this.context.agentPresets, stockColdPresetMounts, this.context, presetId, undefined,
      failure => {
        // Without this the whole four-branch refusal surfaced as one bare code and
        // a session could loop once a minute for an hour without an answer.
        this.log?.record('plugin.preset_failure', {
          sessionId: header.id,
          presetId,
          failure,
        })
      },
    )
    if (retained === undefined) throw new Error('V2_SESSION_PRESET_GENERATION_UNAVAILABLE')
    try {
      const joined = await stockPresetMounts.standingMountFor(agent.ctx)
      if (joined?.key !== retained.lease.key) throw new Error('V2_SESSION_PRESET_GENERATION_UNAVAILABLE')
      if (!hasUnchangedSessionDirectory(agent)) {
        this.invalidateSessionDirectory(header)
        throw new Error('V2_SESSION_DIRECTORY_CHANGED')
      }
      this.#rememberDormantSession(header, retained.lease.key, retained.configuration, workspaceBinding)
    } finally {
      await retained.lease[Symbol.asyncDispose]()
    }
  }

  releaseRootConfiguration(agent: Run2skillAgent): void {
    if (!hasUnchangedSessionDirectory(agent)) this.invalidateSessionDirectory(agent.session.header as DshSessionHeader)
    this.#workspaceBindings.delete(agent)
    this.#stockConfigurations.release(agent)
  }

  invalidateSessionDirectory(header: DshSessionHeader): void {
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: header.id,
      sessionCreatedAt: header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
    })
    this.#changedDirectorySessions.add(lifecycleKey)
    this.#dormantSessions.delete(lifecycleKey)
  }

  async resolveEmptyLearningStatusSession(sessionId: string, signal: AbortSignal) {
    const persistence = this.context.sessionPersistence
    const snapshot = await persistence.stat?.(sessionId, { signal })
    if (
      snapshot === undefined
      || snapshot.formatStatus === 'migration-required'
      || (snapshot.sizeBytes !== undefined && snapshot.sizeBytes > 128 * 1024)
    ) return undefined
    const limit = 64
    const handle = await persistence.open(sessionId, 'read', { signal })
    try {
      const header = handle.header
      if (header.id !== sessionId || classifySessionRoot(header).status !== 'ROOT') return undefined
      const { events } = await handle.read(0, limit, { signal })
      if (events.length >= limit || events.some(event =>
        event.type === 'turn/end' || event.type === 'working-directory/change'
      )) return undefined
      if (header.cwd === undefined) return { sessionId }
      const workspace = await new DshWorkspaceBindingResolver(this.context.workspaceRegistry).resolve(header.cwd)
      if (workspace.status === 'UNAVAILABLE') return undefined
      return workspace.status === 'BOUND'
        ? { sessionId, workspaceBinding: { workspaceId: workspace.workspaceId, canonicalPath: workspace.canonicalPath } }
        : { sessionId }
    } finally {
      await handle.close()
    }
  }

  /**
   * Candidate routes for semantic detection, in preference order.
   *
   * Read on every batch rather than captured once, so editing the two fields on
   * the settings page applies to the next batch without restarting DSH. The
   * pinned route comes first, the fallback second, and either may be absent.
   * An empty list keeps the strict behaviour: no observable route means the
   * batch reports ROUTE_UNAVAILABLE instead of guessing a model.
   */
  detectionRoutes(): readonly DetectionRoute[] {
    // 用户排的优先次序优先。空列表时回落到 Config 里那两段旧字段，保证
    // 「没动过设置页」的既有装置行为一模一样（不新增、不减少可尝试的路由）。
    const preferred = routePreferenceToRoutes(this.routePreference.current())
    if (preferred.length > 0) return preferred
    const settings = retrievalSettings(this.retrievalConfig)
    return [
      detectionRoute(settings.detectionProvider, settings.detectionModel),
      detectionRoute(settings.fallbackProvider, settings.fallbackModel),
    ].filter((route): route is DetectionRoute => route !== undefined)
  }

  async resolveCurrentWorkspace(workspaceId: string) {
    const workspace = this.context.workspaceRegistry.get?.(workspaceId)
    if (
      workspace === undefined
      || workspace.id !== workspaceId
      || workspace.path.length === 0
      || (workspace.status !== undefined && await workspace.status() !== 'ok')
    ) return undefined
    return { workspaceId: workspace.id, canonicalPath: workspace.path }
  }

  async #workspaceBinding(cwd: string | undefined): Promise<StockWorkspaceContractBinding | undefined> {
    if (cwd === undefined) return undefined
    const binding = await new DshWorkspaceBindingResolver(this.context.workspaceRegistry).resolve(cwd)
    return binding.status === 'BOUND'
      ? { workspaceId: binding.workspaceId, canonicalPath: binding.canonicalPath }
      : undefined
  }

  #rememberDormantSession(
    header: DshSessionHeader,
    scope: object,
    configuration: StockSkillRuntimeConfiguration,
    workspaceBinding: StockWorkspaceContractBinding | undefined,
  ): void {
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: header.id,
      sessionCreatedAt: header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
    })
    if (this.#changedDirectorySessions.has(lifecycleKey)) return
    const entry = {
      header,
      scope,
      configuration,
      filesystem: this.context.fs,
      ...(workspaceBinding === undefined ? {} : { workspaceBinding }),
    }
    this.#dormantSessions.set(lifecycleKey, entry)
    this.#hydratedEntries.set(lifecycleKey, entry)
  }

  #currentDormant(session: { readonly scope: object }): boolean {
    return currentStockPresetMount(stockColdPresetMounts, this.context, session.scope) !== undefined
  }

  async #hydrateDormantSessions(): Promise<void> {
    if (this.#hydratedOnce) {
      // close() clears the live map but never the hydrated copy.
      for (const [lifecycleKey, entry] of this.#hydratedEntries) {
        if (!this.#changedDirectorySessions.has(lifecycleKey)) this.#dormantSessions.set(lifecycleKey, entry)
      }
      return
    }
    let snapshots: readonly { readonly header: DshSessionHeader }[]
    try {
      const listed = await new DshSessionGapReader(this.context.sessionPersistence).listSnapshots()
      if (listed.status === 'UNAVAILABLE') return
      snapshots = listed.snapshots
    } catch {
      return
    }
    // Who is dormant is decided by "did this Root Session ever change its working
    // directory", and the old loop answered that by decompressing, parsing and
    // then structured-cloning every event of every Root log — 71 files / 187 MB
    // on this machine, ~7s each, all of it on the startup path and none of it
    // kept. Two changes make that affordable without weakening the judgement:
    // the scan no longer clones (the answer is one boolean), and the logs are
    // read with bounded concurrency instead of one after another.
    const reader = new DshSessionGapReader(this.context.sessionPersistence)
    const rootHeaders = snapshots
      .map(({ header }) => header)
      .filter((header) => classifySessionRoot(header).status === 'ROOT')
    const changed = await mapWithConcurrency(
      rootHeaders,
      HYDRATE_READ_CONCURRENCY,
      async (header) => (await reader.changesWorkingDirectory(header.id)) === true,
    )
    for (let index = 0; index < rootHeaders.length; index += 1) {
      const header = rootHeaders[index]
      if (header === undefined || changed[index] !== false) continue
      try {
        const retained = await acquireStockColdPreset(
          this.context.agentPresets, stockColdPresetMounts, this.context, header.agentPreset,
        )
        if (retained === undefined) continue
        try {
          const workspaceBinding = await this.#workspaceBinding(header.cwd)
          this.#rememberDormantSession(header, retained.lease.key, retained.configuration, workspaceBinding)
        } finally {
          await retained.lease[Symbol.asyncDispose]()
        }
      } catch {
        // One unavailable historical Session must not block recovery of others.
      }
    }
    this.#hydratedOnce = true
  }

  #dormantForView(view: LearningSkillView<Run2skillAgent>) {
    const cwdDigest = deriveSessionCwdDigest(view.cwd)
    return [...this.#dormantSessions.values()].find(session => (
      this.#currentDormant(session)
      &&
      session.scope === view.scope
      && deriveSessionCwdDigest(session.header.cwd) === cwdDigest
    ))
  }

  async open(): Promise<RecoveryRuntime> {
    let domain: Run2skillV2Domain | undefined
    let runtime: DshV2ProductionRuntime<LearningSkillView<Run2skillAgent>> | undefined
    try {
      domain = await openRun2skillV2Domain(this.context)
      // 语义检测优先次序是纯 UI 偏好，存它自己的域。打不开不算致命：
      // 读回来就是空列表，detectionRoutes() 会回落到 Config 的旧字段。
      await this.routePreference.open()
      const publicationAbort = new AbortController()
      await this.#hydrateDormantSessions()
      const viewForAgent = (agent: Run2skillAgent): LearningSkillView<Run2skillAgent> => ({
        ...(agent.session.header.cwd === undefined ? {} : { cwd: agent.session.header.cwd }),
        scope: agent,
        signal: publicationAbort.signal,
      })
      const resolveSession = (lifecycleKey: string) => {
        if (this.#changedDirectorySessions.has(lifecycleKey)) return undefined
        const scope = this.scopes.resolveLifecycleKey(lifecycleKey)
        if (scope.status === 'AVAILABLE') {
          const configuration = this.#stockConfigurations.get(scope.agent)
          if (configuration !== undefined) {
            const workspaceBinding = this.#workspaceBindings.get(scope.agent)
            const filesystem = exactAgentFileSystem(scope.agent)
            return {
              header: scope.agent.session.header as DshSessionHeader,
              view: viewForAgent(scope.agent),
              configuration,
              ...(filesystem === undefined ? {} : { filesystem }),
              ...(workspaceBinding === undefined ? {} : { workspaceBinding }),
            }
          }
          return undefined
        }
        const dormant = this.#dormantSessions.get(lifecycleKey)
        if (dormant === undefined || !this.#currentDormant(dormant)) return undefined
        return {
          header: dormant.header,
          view: {
            ...(dormant.header.cwd === undefined ? {} : { cwd: dormant.header.cwd }),
            scope: dormant.scope as Run2skillAgent,
            signal: publicationAbort.signal,
          },
          configuration: dormant.configuration,
          filesystem: dormant.filesystem,
          ...(dormant.workspaceBinding === undefined ? {} : { workspaceBinding: dormant.workspaceBinding }),
        }
      }
      const resolveSessionByView = (view: LearningSkillView<Run2skillAgent>) => {
        if ('session' in view.scope) {
          const header = view.scope.session.header
          const lifecycleKey = deriveSessionLifecycleKey({
            rootSessionId: header.id,
            sessionCreatedAt: header.createdAt,
            sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
          })
          if (this.#changedDirectorySessions.has(lifecycleKey) || !hasUnchangedSessionDirectory(view.scope)) return undefined
        }
        const dormant = this.#dormantForView(view)
        const configuration = this.#stockConfigurations.get(view.scope) ?? dormant?.configuration
        if (configuration === undefined) return undefined
        if (dormant === undefined && !('session' in view.scope)) return undefined
        const workspaceBinding = this.#workspaceBindings.get(view.scope) ?? dormant?.workspaceBinding
        const filesystem = exactAgentFileSystem(view.scope) ?? dormant?.filesystem
        return {
          header: dormant?.header ?? view.scope.session.header as DshSessionHeader,
          view,
          configuration,
          ...(filesystem === undefined ? {} : { filesystem }),
          ...(workspaceBinding === undefined ? {} : { workspaceBinding }),
        }
      }
      const sessions = typeof this.context.sessions === 'object'
        && this.context.sessions !== null
        && 'get' in this.context.sessions
        && typeof this.context.sessions.get === 'function'
        ? this.context.sessions as { get(id: string): never }
        : { get: (_id: string) => undefined }
      const agents = typeof this.context.agents === 'object'
        && this.context.agents !== null
        && 'get' in this.context.agents
        && typeof this.context.agents.get === 'function'
        ? this.context.agents as { get(id: string): never }
        : { get: (_id: string) => undefined }
      const vectorCache = new PersistentVectorCache(this.context as unknown as RetrievalStorageContext)
      runtime = new DshV2ProductionRuntime(domain, {
        retrieval: {
          settings: () => retrievalSettings(this.retrievalConfig), cache: vectorCache,
          clear: () => vectorCache.clear(), close: () => vectorCache.close(),
        },
        persistence: new DshSessionPersistenceAdapter(this.context.sessionPersistence),
        sessions,
        agents,
        llm: this.context.llm,
        detectionRoutes: () => this.detectionRoutes(),
        skills: this.context.skills,
        workspace: new DshWorkspaceBindingResolver(this.context.workspaceRegistry),
        resolveWorkspace: workspaceId => this.resolveCurrentWorkspace(workspaceId),
        notices: this.notices,
        resolveSession,
        resolveSessionByView,
        automaticLearning: () => true,
        refreshView: view => view.cwd === undefined
          ? view
          : { ...view, cwd: view.cwd.endsWith(sep) ? `${view.cwd}.${sep}` : `${view.cwd}${sep}` },
        onSkillMutation: (target, version) => {
          this.context.emit('fs/observed', target, { kind: 'present', version }, { name: 'write' })
        },
        // A rejected detector answer used to leave nothing behind but a digest,
        // so "the model returned the wrong shape" and "the model cited evidence
        // it may not cite" were indistinguishable after the fact. Log the branch
        // and a bounded excerpt so the next occurrence is diagnosable without a
        // rebuild.
        onInvalidDetectorOutput: diagnosis => {
          this.log?.record('plugin.detector_invalid_output', {
            sessionId: diagnosis.sessionLifecycleKey,
            batchId: diagnosis.batchId,
            callId: diagnosis.callId,
            branch: diagnosis.branch,
            detail: diagnosis.detail,
            excerpt: diagnosis.excerpt,
          })
        },
        // A detector result the store refused to accept used to be recorded as
        // the bare code DETECTOR_COMMIT_FAILED. Two live occurrences sat
        // undiagnosable because "the batch moved under us" and "the store
        // rejected the write" produce the same code.
        onDetectorCommitFailure: diagnosis => {
          this.log?.record('plugin.detector_commit_failed', {
            sessionId: diagnosis.sessionLifecycleKey,
            batchId: diagnosis.batchId,
            attempt: diagnosis.attempt,
            detail: diagnosis.detail,
          })
        },
      })
      await runtime.start()
      const activeRuntime = runtime
      this.currentV2Domain = domain
      this.currentV2Runtime = activeRuntime
      let closed = false
      return {
        scanner: activeRuntime.scanner,
        processCandidate: candidate => activeRuntime.processCandidate(candidate),
        close: async () => {
          if (closed) return
          closed = true
          publicationAbort.abort()
          if (this.currentV2Runtime === activeRuntime) this.currentV2Runtime = undefined
          if (this.currentV2Domain === domain) this.currentV2Domain = undefined
          try {
            await activeRuntime.close()
          } finally {
            this.#dormantSessions.clear()
            await this.routePreference.close().catch(() => undefined)
          }
        },
      }
    } catch (error) {
      if (runtime !== undefined) await runtime.close().catch(() => undefined)
      else if (domain !== undefined) await domain.close().catch(() => undefined)
      this.#dormantSessions.clear()
      throw error
    }
  }
}

function sameHostPath(left: string, right: string): boolean {
  const a = normalize(resolve(left))
  const b = normalize(resolve(right))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function unavailableSummary(lifecycle: RecoveryLifecycle, notices: RuntimeNotices): ObserveSummaryV1 {
  const latest = notices.list().at(-1)
  return ObserveSummaryV1Schema.parse({
    apiVersion: 1,
    status: lifecycle.status === 'RECOVERING' ? 'RECOVERING' : 'DEGRADED',
    capturedCount: 0,
    blockedCaptureCount: 0,
    unsaved: { completeness: 'UNKNOWN', knownCount: 0 },
    recoveryLag: true,
    ...(latest === undefined ? {} : { lastHealthCode: latest.healthCode }),
  })
}

/**
 * The `learning` block of the observe summary. It used to be four literal
 * zeroes, which is why the surface could never show that anything had been
 * learned; these are the real machine-wide Intent counts.
 */
function learningCounts(domain: Run2skillV2Domain): {
  readonly captured: number
  readonly analyzing: number
  readonly learned: number
  readonly needsAttention: number
} {
  const counts = countIntentsV1({
    intents: domain.table('experience_intents').entries(),
    observations: domain.table('turn_observations').entries(),
    batches: domain.table('session_batches').entries(),
  })
  return { captured: domain.table('experience_intents').size, ...counts }
}

function v2Summary(
  domain: Run2skillV2Domain | undefined,
  lifecycle: RecoveryLifecycle,
  notices: RuntimeNotices,
): ObserveSummaryV1 {
  if (domain === undefined) return unavailableSummary(lifecycle, notices)
  const snapshot = lifecycle.snapshot()
  const latest = notices.list().at(-1)
  const status = lifecycle.status === 'READY' && !snapshot.recoveryLag
    ? 'READY'
    : lifecycle.status === 'RECOVERING'
      ? 'RECOVERING'
      : 'DEGRADED'
  return ObserveSummaryV1Schema.parse({
    apiVersion: 1,
    status,
    capturedCount: domain.table('turn_observations').size,
    blockedCaptureCount: 0,
    learning: learningCounts(domain),
    unsaved: {
      completeness: status === 'READY' && notices.unsavedCompletenessKnown() ? 'KNOWN' : 'UNKNOWN',
      knownCount: notices.list().filter(item => item.kind === 'UNSAVED_SIGNAL').length,
    },
    recoveryLag: snapshot.recoveryLag,
    ...(latest === undefined ? {} : { lastHealthCode: latest.healthCode }),
  })
}

export async function apply(context: Run2skillHostContext, config: RetrievalConfig): Promise<() => Promise<void>> {
  const log = attachFileLog(context as unknown as Context)
  // RuntimeNotices is memory-only, so a health code explaining a stuck recovery
  // died with the process. Mirror every recorded notice into the plugin log.
  const notices = new RuntimeNotices({
    onRecord: notice => {
      log.record('runtime.health', {
        healthCode: notice.healthCode,
        sessionId: notice.sessionId,
        count: notice.count,
        ...(notice.detail === undefined ? {} : { detail: notice.detail }),
      })
    },
  })
  const scopes = new ExactAgentScopeRegistry<Run2skillAgent>()
  const scopeDisposers = new WeakMap<Run2skillAgent, () => void>()
  const mutationGate = new HostMutationGate()
  const factory = new Run2skillV2RuntimeFactory(context, notices, scopes, config, log)
  const lifecycle = new RecoveryLifecycle(factory, candidateKey, notices, {
    // Do not hold plugin load for the whole historical replay. Measured on this
    // machine: `plugin.apply` -> `plugin.ready` took 10 minutes because every
    // Session (43 roots, ~250 MB of logs) was replayed inside `await start()`.
    // The baseline gate awaits `whenIdle()` before it trusts a snapshot, so the
    // GUI can come up while replay continues, without any baseline being read
    // half-scanned.
    blockStartupOnInitialPass: false,
    reportFailure: error => {
      log.record('plugin.recovery_failed', {
        message: error instanceof Error ? error.message : String(error),
      })
    },
    // Timestamps per recovery stage. Without them "DSH takes ten minutes to become
    // usable" and "the V2 runtime was never published" produce the same log: one
    // `plugin.ready` line and then silence. `recover.ready` is the proof the runtime
    // exists; its absence names the stage that never returned.
    onStage: (stage, elapsedMs) => {
      log.record('plugin.recovery_stage', { stage, elapsedMs })
    },
  })
  const ingress = new SessionCoordinateIngress(
    candidate => { lifecycle.accept(candidate) },
    health => {
      notices.record({ healthCode: health.code, sessionId: 'global' })
      log.record('ingress.health', { healthCode: health.code })
    },
  )
  let accepting = true
  log.record('plugin.apply', { logFile: log.file, advancedRecall: config.advancedRecall?.get() })

  // Generation self-check: `runtimeAttention` is a synchronous projection, so the
  // identity is computed once here and refreshed lazily (at most every
  // GENERATION_REFRESH_MS) the next time attention is read. An unresolved
  // identity simply omits the block.
  let generation: ReturnType<typeof projectRuntimeGeneration> | undefined
  let lastGenerationProbe = 0
  let probing = false
  const refreshGeneration = async (): Promise<void> => {
    if (probing) return
    probing = true
    try {
      const identity = await identifyGeneration()
      generation = projectRuntimeGeneration(identity)
      lastGenerationProbe = Date.now()
      if (identity.restartRequired) {
        log.record('plugin.generation_stale', {
          codeGeneration: identity.codeGeneration,
          diskGeneration: identity.diskGeneration,
        })
      }
    } catch (error) {
      lastGenerationProbe = Date.now()
      log.record('plugin.generation_probe_failed', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      probing = false
    }
  }
  const maybeRefreshGeneration = (): void => {
    if (Date.now() - lastGenerationProbe < GENERATION_REFRESH_MS) return
    void refreshGeneration()
  }
  await refreshGeneration()

  context.on('session/event', (session: DshSessionProjection, event: DshSessionEvent) => {
    if (accepting) {
      if (event.type === 'working-directory/change') factory.invalidateSessionDirectory(session.header)
      ingress.observe(session.header, event)
    }
  })
  // One probe line per Agent process. The baseline gate below has four silent
  // predicates and not one of them leaves a trace when it rejects, so a session
  // can accumulate hundreds of Turns with no baseline and no explanation. Record
  // the inputs once per Agent instead of guessing which clause failed.
  const preStepProbed = new Set<string>()
  // The gate below used to run exactly once, at `step === 1` — which is precisely the
  // moment the V2 runtime does not exist yet, because the factory only publishes it
  // after `runtime.start()` resolves. Every Session therefore recorded its one attempt
  // as NO_RUNTIME and never tried again: 336 Sessions with Turn observations, 0 with a
  // baseline. Retrying is what makes the gate reachable at all.
  //
  // Bounded by wall clock, not by step count. A step budget assumed recovery finishes
  // inside a handful of steps, but recovery here takes 3-13 minutes (factory open ~2-4
  // min, gap scan ~4-9 min) while a long Turn burns eight steps in well under a minute.
  // Whenever recovery outlasted the step budget the gate closed for good: the Session
  // kept observing Turns with no baseline and no way back. Fifteen minutes covers the
  // slowest observed recovery with margin; one cheap snapshot read per step costs
  // nothing next to a Turn that has no baseline at all.
  const BASELINE_GATE_WINDOW_MS = 15 * 60_000
  // Keyed by Turn, not by Agent. An Agent survives across Turns on this host — the same
  // agentId re-enters pre-step at step 1 for every new Turn — so an Agent-keyed Set let
  // exactly one window per process capture a baseline. Every later Turn then found the
  // observed cursor already past its window start, so `atPreTurnBoundary` was false and
  // `complete` could never be true again: 530 batches, 5 complete. Still bounded per Turn
  // by BASELINE_GATE_WINDOW_MS so a stalled runtime still gives up instead of probing
  // forever.
  const baselinePreparedTurn = new WeakMap<Run2skillAgent, number>()
  // When the gate first saw a usable capture. Measured from there, not from the Agent's
  // first pre-step: that first attempt is almost always inside recovery, and recovery on
  // this machine has taken up to 137 minutes (factory open ~2-4 min, historical replay
  // another 80). A 15-minute window started at the first attempt was therefore already
  // closed by the time a baseline became obtainable at all, which is why 541 batches
  // produced 8 complete baselines. The clock now starts the first moment the capture is
  // READY and caught up.
  // Both clocks below are per Turn, not per Agent. Keyed per Agent they were really per
  // process: the first Turn after a restart opened the window and spent it, and every
  // later Turn — including the ones that carry a human message and produce a READY
  // detector result — found the window long expired, because the next scheduled Turn
  // arrives two hours later. That is exactly the split the data shows: every complete
  // baseline sits on a Turn the detector scored NONE, and every Turn that produced
  // intents has an incomplete baseline. `baselinePreparedTurn` already guarantees one
  // capture per Turn, so the window only has to bound a single Turn's probing.
  interface BaselineGateState {
    readonly turn: number
    readonly firstSeenAt: number
    openedAt: number | undefined
  }
  const baselineGateTurn = new WeakMap<Run2skillAgent, BaselineGateState>()
  // Safety valve for the wait itself, so "start the clock later" cannot degrade into
  // probing forever on a runtime that never becomes ready. Generous by design: the slowest
  // recovery on record is 137 minutes, and the gate costs one snapshot read per step.
  const BASELINE_GATE_MAX_WAIT_MS = 4 * 60 * 60_000
  // How long the gate may wait for the capture side to settle. The historical replay runs
  // 13 minutes on this machine and used to be awaited unbounded here, freezing the first
  // Turn of every Session for that whole span; giving up after a few seconds and retrying
  // on a later step is the honest trade — a half-scanned snapshot is worse than no snapshot.
  const BASELINE_GATE_SETTLE_MS = 5_000
  context.on('agent/pre-step', async ({ agent, step, turn }: AgentPreStepPayload, next: () => Promise<unknown>) => {
    if (step <= 1 && !preStepProbed.has(agent.id)) {
      preStepProbed.add(agent.id)
      const headerId = agent.session.header.id
      log.record('plugin.pre_step_probe', {
        agentId: agent.id || '(empty)',
        headerId: headerId || '(empty)',
        identityMatch: headerId === agent.id && agent.id.length > 0,
        accepting,
        runtimePresent: factory.currentV2Runtime !== undefined,
        step,
      })
    }
    if (accepting && !scopeDisposers.has(agent)) {
      let disposeScope: (() => void) | undefined
      try {
        disposeScope = scopes.register(agent)
        await factory.captureRootConfiguration(agent)
        scopeDisposers.set(agent, disposeScope)
        factory.wakeLearning()
        factory.wakePublication()
        factory.wakeCuration()
      } catch (error) {
        disposeScope?.()
        // 这里原先是空 catch：只记一条 AGENT_SCOPE_UNAVAILABLE，真实原因彻底丢掉。
        // 结果是健康码刷了几千条，却没人知道到底哪一步失败。至少把原因写进日志。
        const reason = error instanceof Error ? error.message : String(error)
        log.record('plugin.scope_unavailable', {
          sessionId: agent.id || 'global',
          error: reason,
        })
        // 分出一个独立的健康码：`V2_ROOT_CONFIGURATION_UNAVAILABLE` 表示「认不出这台
        // 设备上装的 skill 根契约」，它跟「作用域注册失败」是两回事 —— 前者要运维去看
        // preset 组合，后者只是这一步没成。以前两者都记成 AGENT_SCOPE_UNAVAILABLE，
        // 结果日志里 8101 条同一份笼统状态，把真正的 4667 条根因埋掉了。
        notices.record({
          healthCode: reason === 'V2_ROOT_CONFIGURATION_UNAVAILABLE'
            ? 'V2_ROOT_CONFIGURATION_UNAVAILABLE'
            : 'AGENT_SCOPE_UNAVAILABLE',
          sessionId: agent.id || 'global',
        })
      }
    }
    const now = Date.now()
    const gateTurnState = baselineGateTurn.get(agent)
    let gate = gateTurnState !== undefined && gateTurnState.turn === turn ? gateTurnState : undefined
    if (gate === undefined) {
      gate = { turn, firstSeenAt: now, openedAt: undefined }
      baselineGateTurn.set(agent, gate)
    }
    const gateOpenedAt = gate.openedAt
    if (
      accepting
      && baselinePreparedTurn.get(agent) !== turn
      && (gateOpenedAt === undefined || now - gateOpenedAt <= BASELINE_GATE_WINDOW_MS)
      && now - gate.firstSeenAt <= BASELINE_GATE_MAX_WAIT_MS
      && agent.id.length > 0
      && agent.session.header.id === agent.id
    ) {
      try {
        const runtime = factory.currentV2Runtime
        if (runtime === undefined) {
          // Silence here is what let 332 of 334 sessions accumulate Turn
          // observations with no baseline and no explaining log line: the whole
          // block simply did nothing. Say so instead — and do NOT give up for
          // the rest of the Agent, because at step 1 the runtime is not built yet
          // by construction and a later step will usually find it.
          log.record('plugin.baseline_skipped', { sessionId: agent.id, reason: 'NO_RUNTIME', step })
          return await next()
        }
        await ingress.whenDispatched()
        // Read the state before waiting on it. While recovery is still running no amount
        // of waiting here can make the capture usable, and every pre-step paid the full
        // settle timeout for nothing — which also slowed the very Turn the gate was
        // trying to prepare. Only a READY-but-busy capture is worth waiting for.
        const before = lifecycle.snapshot()
        const capture = before.status === 'READY'
          ? (await lifecycle.settleWithin(BASELINE_GATE_SETTLE_MS), lifecycle.snapshot())
          : before
        if (
          capture.status !== 'READY'
          || capture.recoveryLag
          || capture.catchupNeeded
          || capture.queueDepth > 0
        ) {
          log.record('plugin.baseline_skipped', {
            sessionId: agent.id,
            reason: 'CAPTURE_NOT_CAUGHT_UP',
            step,
            status: capture.status,
            recoveryLag: capture.recoveryLag,
            catchupNeeded: capture.catchupNeeded,
            queueDepth: capture.queueDepth,
          })
          return await next()
        }
        // Start (or keep) the window from the first usable capture. Everything before
        // this point was recovery, where no amount of retrying could produce a baseline.
        if (gate.openedAt === undefined) gate.openedAt = Date.now()
        const header = agent.session.header
        const lifecycleKey = deriveSessionLifecycleKey({
          rootSessionId: header.id,
          sessionCreatedAt: header.createdAt,
          sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
        })
        const prepared = await runtime.pipeline.prepareSessionWindow(lifecycleKey)
        // `false` means the window was already described (or the cursor is not on
        // the pre-Turn boundary yet, so a capture now would describe the wrong
        // moment). Either way nothing was captured, and pinning the Turn as done
        // would spend the only attempt this Turn had. Leave it unset so the next
        // step can retry once detection has caught up.
        if (!prepared) {
          log.record('plugin.baseline_deferred', { sessionId: agent.id, sessionLifecycleKey: lifecycleKey, step })
          return await next()
        }
        baselinePreparedTurn.set(agent, turn)
        // Reaching here means the gate opened and the capture completed. Without
        // this line a successful prepare is indistinguishable from the gate never
        // running at all — which is exactly the state that hid the bug for days.
        log.record('plugin.baseline_prepared', { sessionId: agent.id, sessionLifecycleKey: lifecycleKey, step })
      } catch (error) {
        // Same trap as the scope catch above: a bare `catch {}` here meant the
        // only trace of a baseline that never got captured was a health code
        // saying "unavailable", never why. 332 of 334 sessions on this machine
        // have Turn observations but no baseline at all, and the log could not
        // say which of the four gates rejected them.
        const reason = error instanceof Error ? error.message : String(error)
        log.record('plugin.baseline_unavailable', {
          sessionId: agent.id || 'global',
          error: reason,
          step,
        })
        notices.record({ healthCode: 'V2_BASELINE_UNAVAILABLE', sessionId: agent.id, detail: reason })
      }
    }
    return await next()
  })
  context.on('agent/disposed', ({ agent }: AgentDisposedPayload) => {
    scopeDisposers.get(agent)?.()
    scopeDisposers.delete(agent)
    factory.releaseRootConfiguration(agent)
    factory.wakeLearning()
  })

  const readSummary = (): ObserveSummaryV1 => {
    return v2Summary(factory.currentV2Domain, lifecycle, notices)
  }
  const resolveCurrentWorkspace = (workspaceId: string) => factory.resolveCurrentWorkspace(workspaceId)
  const unavailableV2Rpc: ObserveSummaryRpcHandler = async () => ({
    ok: false,
    error: { code: 'internal', message: 'run2skill v2 unavailable', details: {} },
  })
  const v2Authorizer = new V2CurrentScopeAuthorizer(resolveCurrentWorkspace)
  const v2LearningRpc: ObserveSummaryRpcHandler = async (endpoint, payload, signal) => {
    const attention = factory.currentV2Runtime?.attention
    return attention === undefined
      ? await unavailableV2Rpc(endpoint, payload, signal)
      : await attention.handler(unavailableV2Rpc)(endpoint, payload, signal)
  }
  const v2ProposalRpc = createV2ProposalRpcHandler(
    () => factory.currentV2Domain,
    {
      authorizer: v2Authorizer,
      reviews: domain => factory.currentV2Domain === domain
        ? factory.currentV2Runtime?.proposals.reviews
        : undefined,
      present: async input => {
        const presenter = factory.currentV2Runtime?.proposals.presenter
        if (presenter === undefined) throw new Error('V2_PROPOSAL_PRESENTER_UNAVAILABLE')
        return await presenter.present(input)
      },
      publications: domain => factory.currentV2Domain === domain
        ? factory.currentV2Runtime?.proposals.publications
        : undefined,
      refreshes: domain => factory.currentV2Domain === domain
        ? factory.currentV2Runtime?.proposals.refreshes
        : undefined,
      revisions: domain => factory.currentV2Domain === domain
        ? factory.currentV2Runtime?.proposals.revisions
        : undefined,
      readHealth: () => {
        const snapshot = lifecycle.snapshot()
        return {
          status: lifecycle.status === 'READY'
            ? 'READY'
            : lifecycle.status === 'RECOVERING'
              ? 'RECOVERING'
              : 'DEGRADED',
          recoveryLag: snapshot.recoveryLag,
          ...(notices.list().at(-1)?.healthCode === undefined
            ? {}
            : { lastHealthCode: notices.list().at(-1)!.healthCode }),
        }
      },
      runtimeAttention: sessionId => {
        maybeRefreshGeneration()
        return projectRuntimeAttention(notices, sessionId, generation)
      },
      learningActions: async currentScope => await (factory.currentV2Runtime?.attention.project(currentScope) ?? []),
    },
    v2LearningRpc,
  )
  const v2LearningStatusRpc = createV2LearningStatusRpcHandler(
    () => factory.currentV2Domain,
    {
      resolveSession: lifecycleKey => factory.currentV2Runtime?.learningStatusSession(lifecycleKey),
      resolveEmptySession: (id, signal) => factory.resolveEmptyLearningStatusSession(id, signal),
      resolveWorkspace: resolveCurrentWorkspace,
      requestSynthesis: async lifecycleKey => {
        const runtime = factory.currentV2Runtime
        if (runtime === undefined) throw new Error('V2_RUNTIME_UNAVAILABLE')
        return await runtime.requestSynthesis(lifecycleKey)
      },
    },
    createPurgeRpcHandler(
      () => factory.currentV2Runtime?.purge,
      v2ProposalRpc,
      { runMutation: operation => mutationGate.run(operation) },
    ),
  )
  const v2Rpc = createV2RecentSkillActivityRpcHandler(
    () => factory.currentV2Domain,
    resolveCurrentWorkspace,
    createV2ConsolidationRpcHandler(
      () => factory.currentV2Runtime,
      { runMutation: operation => mutationGate.run(operation) },
      v2LearningStatusRpc,
    ),
  )
  const recallTelemetryRpc = createRecallTelemetryRpcHandler(
    () => factory.currentV2Domain,
    resolveCurrentWorkspace,
    v2Rpc,
  )
  const modelCatalogRpc = createModelCatalogRpcHandler(
    () => context.llm as unknown as DshLlmPort,
    recallTelemetryRpc,
  )
  const detectionRoutesRpc = createDetectionRoutesRpcHandler(
    () => factory.routePreference,
    modelCatalogRpc,
  )
  // Project-level aggregation: how much this project learned and from how many
  // Sessions. Inserted here rather than folded into `observe-summary` because
  // that summary is a whole-machine view and cannot answer "this project".
  const projectSummaryRpc = createV2ProjectSummaryRpcHandler(
    () => factory.currentV2Domain,
    { resolveWorkspace: resolveCurrentWorkspace },
    detectionRoutesRpc,
  )
  const remoteHandler = createObserveSummaryRpcHandler(
    readSummary,
    projectSummaryRpc,
  )
  new Run2skillRemoteService(context as unknown as Context, remoteHandler)

  // Startup is now non-blocking, so `plugin.ready` can be reported immediately and
  // the replay time is reported separately when it actually finishes. Without that
  // split the log could not tell "plugin loaded fast" from "replay still running",
  // which is exactly what made the 10 minute startup look like dead air.
  const startupStartedAt = Date.now()
  await lifecycle.start()
  log.record('plugin.ready', {
    status: lifecycle.status,
    elapsedMs: Date.now() - startupStartedAt,
  })
  void lifecycle.whenIdle().then(() => {
    // snapshot() carries `status` already; spreading it after a literal status would
    // be overwritten and TS flags the duplicate. One source of truth.
    log.record('plugin.replay_finished', {
      elapsedMs: Date.now() - startupStartedAt,
      ...lifecycle.snapshot(),
    })
  }, (error: unknown) => {
    log.record('plugin.replay_failed', {
      elapsedMs: Date.now() - startupStartedAt,
      message: error instanceof Error ? error.message : String(error),
    })
  })
  return async () => {
    accepting = false
    log.record('plugin.dispose', {})
    try {
      await lifecycle.dispose()
    } finally {
      scopes.clear()
      log.dispose()
    }
  }
}
