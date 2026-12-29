import type {
  ExperienceIntentV2,
  TurnObservationV2,
} from '../../domain/v2/schemas.js'

/**
 * Cross-Session context for the detection stage.
 *
 * A Session batch is a narrow window: five Turns of one conversation. Reusable
 * experience, however, accumulates across every Session of the same project -
 * and the strongest patterns are the ones that show up again in an unrelated
 * project. Detecting inside a single Session therefore kept re-learning the
 * same thing while never noticing that two Sessions were describing halves of
 * one workflow.
 *
 * This module closes that gap without inventing a second aggregation state
 * machine. It reads what the project has *already* learned and hands it to the
 * detection model as context, so a single Intent can be written with the whole
 * project in view. Everything downstream (ownership, recall, coverage,
 * generation, publication) keeps working on one Intent as before.
 *
 * The grouping key is the behaviour signature: it is derived from the normalised
 * experience facts, so two Sessions that learned the same rule produce the same
 * signature. Counting the distinct Workspaces behind one signature is what makes
 * a cross-project promotion defensible - a pattern seen in one project is a
 * project habit, a pattern seen in two unrelated projects is a real technique.
 */

/**
 * Intents that already cleared ownership arbitration are the only ones worth
 * echoing back. Everything earlier in the pipeline is still being decided, so
 * repeating it would feed the next Session a guess as if it were knowledge.
 */
const LEARNED_STATUSES: ReadonlySet<ExperienceIntentV2['status']> = new Set<ExperienceIntentV2['status']>([
  'RUN2SKILL_OWNED',
  'RECALLING',
  'COVERAGE_READY',
  'COVERAGE_ANALYZING',
  'COVERED',
  'COVERED_NEEDS_CONFIRMATION',
  'COVERAGE_RETRY_AUTHORIZED',
  'CREATE_AUTHORIZED',
  'MERGE_AUTHORIZED',
  'GENERATING',
  'PROPOSAL_READY',
])

/** Caps. The whole list rides inside the detection prompt, so it must stay small. */
const MAX_ENTRIES = 12
const MAX_SUMMARY_CHARS = 300
const MAX_STEPS = 6
const MAX_STEP_CHARS = 120
/** A single behaviour repeated across many Sessions must not crowd out others. */
const MAX_INTENTS_SCANNED = 2_000

/**
 * One prior experience offered as context. `projectCount` is the number of
 * distinct Workspaces whose learned experience carries the same behaviour
 * signature; `sameProject` marks entries this Workspace already learned itself.
 */
export interface KnownExperienceV1 {
  readonly experienceType: 'WORKFLOW' | 'CONSTRAINT' | 'CORRECTION'
  readonly applicabilitySummary: string
  readonly keySteps: readonly string[]
  readonly projectCount: number
  readonly sameProject: boolean
}

export interface KnownExperienceSourcesV1 {
  readonly intents: Iterable<readonly [string, unknown]>
  /** Point lookup: only the observations an Intent cites are read. */
  readonly readObservation: (observationId: string) => unknown
  readonly parseIntent: (value: unknown) => ExperienceIntentV2
  readonly parseObservation: (value: unknown) => TurnObservationV2
  readonly sessionLifecycleKey: string
  /** Workspace of the Session being detected, resolved from its own observations. */
  readonly currentWorkspaceId: string | undefined
}

function clip(value: string, maxChars: number): string {
  const trimmed = value.trim()
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}\u2026`
}

function projectWorkspaceOf(observation: TurnObservationV2 | undefined): string | undefined {
  const binding = observation?.scopeBinding
  return binding?.status === 'PROJECT' ? binding.workspaceId : undefined
}

/**
 * The Workspace an Intent belongs to is not stored on the Intent: it is derived
 * from the observations the Intent cites, which carry the scope binding decided
 * when the Turn was observed. An observation with no project binding (USER scope
 * or unresolved) contributes no Workspace, so such experience never counts
 * towards cross-project promotion.
 */
function workspaceOfIntent(
  intent: ExperienceIntentV2,
  sources: KnownExperienceSourcesV1,
): string | undefined {
  for (const ref of intent.evidenceRefs) {
    let observation: TurnObservationV2
    try {
      observation = sources.parseObservation(sources.readObservation(ref.observationId))
    } catch {
      continue
    }
    const workspaceId = projectWorkspaceOf(observation)
    if (workspaceId !== undefined) return workspaceId
  }
  return undefined
}

/**
 * Collects cross-Session context for one detection run.
 *
 * Returns an empty list when the project has not learned anything yet, which is
 * the common case today - that is not a failure, it just means the first
 * experience has nothing to build on.
 */
export function collectKnownExperiencesV1(sources: KnownExperienceSourcesV1): readonly KnownExperienceV1[] {
  interface Group {
    experienceType: KnownExperienceV1['experienceType']
    summary: string
    steps: readonly string[]
    workspaces: Set<string>
    sameProject: boolean
  }
  const groups = new Map<string, Group>()
  let scanned = 0

  for (const [, raw] of sources.intents) {
    if (scanned >= MAX_INTENTS_SCANNED) break
    scanned += 1
    let intent: ExperienceIntentV2
    try {
      intent = sources.parseIntent(raw)
    } catch {
      continue
    }
    if (!LEARNED_STATUSES.has(intent.status)) continue
    const workspaceId = workspaceOfIntent(intent, sources)
    if (workspaceId === undefined) continue

    const existing = groups.get(intent.behaviorSignature)
    if (existing === undefined) {
      groups.set(intent.behaviorSignature, {
        experienceType: intent.experienceType,
        summary: intent.applicabilitySummary,
        steps: intent.keySteps,
        workspaces: new Set([workspaceId]),
        sameProject: workspaceId === sources.currentWorkspaceId,
      })
      continue
    }
    existing.workspaces.add(workspaceId)
    if (workspaceId === sources.currentWorkspaceId) existing.sameProject = true
    // Keep the fullest description found for the same behaviour.
    if (intent.applicabilitySummary.length > existing.summary.length) {
      existing.summary = intent.applicabilitySummary
      existing.steps = intent.keySteps
    }
  }

  const selected: KnownExperienceV1[] = []
  for (const group of groups.values()) {
    const projectCount = group.workspaces.size
    // This project's own experience, or a pattern independently learned by at
    // least two unrelated projects. Anything else is local noise.
    if (!group.sameProject && projectCount < 2) continue
    selected.push({
      experienceType: group.experienceType,
      applicabilitySummary: clip(group.summary, MAX_SUMMARY_CHARS),
      keySteps: group.steps.slice(0, MAX_STEPS).map(step => clip(step, MAX_STEP_CHARS)),
      projectCount,
      sameProject: group.sameProject,
    })
  }

  return selected
    .sort((left, right) => (
      Number(right.sameProject) - Number(left.sameProject)
      || right.projectCount - left.projectCount
      || left.applicabilitySummary.localeCompare(right.applicabilitySummary)
    ))
    .slice(0, MAX_ENTRIES)
}

/** Exposed for tests and for the settings surface. */
export const KNOWN_EXPERIENCE_LIMITS = Object.freeze({
  maxEntries: MAX_ENTRIES,
  maxSummaryChars: MAX_SUMMARY_CHARS,
  maxSteps: MAX_STEPS,
  maxStepChars: MAX_STEP_CHARS,
  maxIntentsScanned: MAX_INTENTS_SCANNED,
})
