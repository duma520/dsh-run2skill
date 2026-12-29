/**
 * `learning/project-summary` — how much this project has learned, and from how
 * many Sessions.
 *
 * Why a new endpoint instead of a field on `observe-summary`: the observe
 * summary is a whole-machine view (it counts every Turn in the store), so it
 * cannot answer "this project". Reading it from the settings surface would have
 * needed a workspace id that the endpoint does not accept. The scope authorizer
 * here is the same one `learning/status` uses, so the two cannot disagree about
 * what "current project" means.
 *
 * Honesty constraints, deliberately enforced by the shape of the response:
 * - `sessions` counts distinct Sessions that produced an Intent for this
 *   project, not distinct Sessions that merely ran. A project can have 151
 *   recorded Sessions and 0 learned experiences; reporting "151" as progress
 *   would be a lie about what learning happened.
 * - `corroborated` stays 0 until a second project independently learns the same
 *   behaviour. It is not a bug or a placeholder — it is today's real value.
 */
import { z } from 'zod'
import type { Run2skillV2Domain } from '../dsh-storage/v2-types.js'
import { CurrentScopeV1Schema, type CurrentWorkspaceResolver } from './current-scope-authorizer.js'
import type { ObserveRpcResult, ObserveSummaryRpcHandler } from './observe-summary-rpc.js'
import {
  summarizeCaptureHealthV1,
  summarizeProjectLearningV1,
  type ProjectCaptureHealthV1,
  type ProjectLearningV1,
} from '../../application/detection/project-learning.js'

export const PROJECT_SUMMARY_ENDPOINT = 'learning/project-summary'

const requestSchema = z.object({
  apiVersion: z.literal(1),
  currentScope: CurrentScopeV1Schema,
}).strict()

export interface ProjectSummaryV1 {
  readonly apiVersion: 1
  readonly scope: 'PROJECT' | 'USER'
  readonly workspaceId?: string
  readonly learning: ProjectLearningV1
  readonly capture: ProjectCaptureHealthV1
}

export interface V2ProjectSummaryRpcOptions {
  readonly resolveWorkspace: CurrentWorkspaceResolver
}

function error(code: string, message: string): ObserveRpcResult<never> {
  return { ok: false, error: { code, message, details: {} } }
}

function emptyLearning(): ProjectLearningV1 {
  return { intents: 0, sessions: 0, learned: 0, needsAttention: 0, analyzing: 0, corroborated: 0 }
}

function emptyCapture(): ProjectCaptureHealthV1 {
  return { batches: 0, withBaseline: 0, routeUnavailable: 0, invalidDetectorOutput: 0 }
}

function summarize(
  domain: Run2skillV2Domain,
  workspaceId: string | undefined,
): { readonly learning: ProjectLearningV1; readonly capture: ProjectCaptureHealthV1 } {
  // The USER_ONLY scope has no project to aggregate over. Returning zeroes is
  // the correct answer there, not a degraded one: nothing is scoped to a user
  // in this schema yet.
  if (workspaceId === undefined) return { learning: emptyLearning(), capture: emptyCapture() }
  const sources = {
    intents: domain.table('experience_intents').entries(),
    observations: domain.table('turn_observations').entries(),
    batches: domain.table('session_batches').entries(),
  }
  return {
    learning: summarizeProjectLearningV1(workspaceId, sources),
    capture: summarizeCaptureHealthV1(workspaceId, sources),
  }
}

export function createV2ProjectSummaryRpcHandler(
  getDomain: () => Run2skillV2Domain | undefined,
  options: V2ProjectSummaryRpcOptions,
  fallback?: ObserveSummaryRpcHandler,
): ObserveSummaryRpcHandler {
  return async (endpoint, payload, signal) => {
    if (endpoint !== PROJECT_SUMMARY_ENDPOINT) {
      return fallback === undefined
        ? error('bad-request', 'invalid project summary request')
        : await fallback(endpoint, payload, signal)
    }
    const request = requestSchema.safeParse(payload)
    if (!request.success) return error('bad-request', 'invalid project summary request')
    if (signal.aborted) return error('cancelled', 'project summary request cancelled')
    const domain = getDomain()
    if (domain === undefined) return error('unavailable', 'project summary unavailable')
    try {
      const { currentScope } = request.data
      if (currentScope.kind === 'USER_ONLY') {
        const { learning, capture } = summarize(domain, undefined)
        const value: ProjectSummaryV1 = { apiVersion: 1, scope: 'USER', learning, capture }
        return { ok: true, value }
      }
      const workspace = await options.resolveWorkspace(currentScope.workspaceId)
      // A scope naming a workspace that is not registered or not healthy is a
      // conflict, not an empty result: reporting zero would read as "this
      // project learned nothing" when the truth is "we could not look".
      if (workspace === undefined || signal.aborted) {
        return error('conflict', 'current workspace unavailable')
      }
      const { learning, capture } = summarize(domain, workspace.workspaceId)
      const value: ProjectSummaryV1 = {
        apiVersion: 1,
        scope: 'PROJECT',
        workspaceId: workspace.workspaceId,
        learning,
        capture,
      }
      return { ok: true, value }
    } catch {
      return error('internal', 'project summary unavailable')
    }
  }
}
