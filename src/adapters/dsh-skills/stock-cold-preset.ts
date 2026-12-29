import {
  STOCK_PRESET_COMPOSITION_DIGESTS,
  declaresStockSkillFilesystemRow,
  hasStockPresetComposition,
  resolveMountedStockSkillRuntimeConfiguration,
  type StockComposedAgentProjection,
  type StockPresetMountProjection,
  type StockSkillRuntimeConfiguration,
} from './stock-root-contract.js'

export interface StockPresetLease {
  readonly key: object
  [Symbol.asyncDispose](): Promise<void>
}

export interface StockColdPresetRegistry {
  acquireScope(id: string): Promise<StockPresetLease>
}

export interface StockColdPresetMount {
  readonly key: object | undefined
  readonly presetId: string
  readonly fiber: StockPresetMountProjection['fiber'] & {
    readonly ctx: StockComposedAgentProjection['ctx']
  }
  readonly tree: NonNullable<StockPresetMountProjection['tree']>
}

export interface StockColdPresetMounts {
  liveMounts(hostContext: object): readonly StockColdPresetMount[]
}

/**
 * Why the cold path refused to retain a preset generation.
 *
 * The caller turns every one of these into the same
 * `V2_SESSION_PRESET_GENERATION_UNAVAILABLE`, which is why a session stuck in a
 * retry loop could report for an hour without saying what was wrong. The reason
 * says which check failed; it never changes the decision.
 */
export type StockColdPresetFailure =
  | 'PRESET_NOT_STANDARD'
  | 'PRESET_SCOPE_UNAVAILABLE'
  | 'PRESET_MOUNT_NOT_LIVE'
  | 'PRESET_MOUNT_AMBIGUOUS'
  | 'PRESET_MOUNT_STALE'
  | 'PRESET_CONFIGURATION_UNRESOLVED'

/** A retained generation remains usable only while it is the sole standard mount in this Host. */
export function currentStockPresetMount(
  mounts: StockColdPresetMounts,
  hostContext: object,
  key: object,
  expectedDigest: string | readonly string[] = STOCK_PRESET_COMPOSITION_DIGESTS.standard,
): StockColdPresetMount | undefined {
  return describeStockPresetMount(mounts, hostContext, key, expectedDigest).mount
}

/**
 * Same admission test as {@link currentStockPresetMount}, plus the reason.
 *
 * Split out so a stuck scope can name the failing check without duplicating it:
 * one implementation decides, the other only explains.
 */
export function describeStockPresetMount(
  mounts: StockColdPresetMounts,
  hostContext: object,
  key: object,
  expectedDigest: string | readonly string[] = STOCK_PRESET_COMPOSITION_DIGESTS.standard,
): { readonly mount: StockColdPresetMount | undefined; readonly failure?: StockColdPresetFailure } {
  // Match the generation we actually leased instead of counting standard
  // generations in the whole Host. A retired generation stays live until its
  // last Agent lets go, so a long-running Host normally holds several: on this
  // machine that made every new Session fail with PRESET_MOUNT_AMBIGUOUS for as
  // long as any older Session stayed open, once every 30-60 seconds, forever.
  // The warm path (standingMountFor) has always matched on the parent key for
  // exactly this reason; the cold path was the outlier.
  const live = mounts.liveMounts(hostContext)
  const owned = live.filter(mount => mount.key === key)
  if (owned.length === 0) {
    return {
      mount: undefined,
      failure: live.some(mount => mount.presetId === 'standard') ? 'PRESET_MOUNT_STALE' : 'PRESET_MOUNT_NOT_LIVE',
    }
  }
  // Two mounts cannot share one retained generation key; treat it as corruption
  // rather than picking one.
  if (owned.length > 1) return { mount: undefined, failure: 'PRESET_MOUNT_AMBIGUOUS' }
  const mount = owned[0]
  if (mount === undefined) return { mount: undefined, failure: 'PRESET_MOUNT_NOT_LIVE' }
  if (mount.presetId !== 'standard') return { mount: undefined, failure: 'PRESET_NOT_STANDARD' }
  // Same two-step admission as resolveStockSkillRuntimeConfiguration: the pinned
  // digest is the strongest evidence, and the structural check keeps the stock
  // preset working after an upstream release changes that digest. Without the
  // fallback here, the cold path throws V2_SESSION_PRESET_GENERATION_UNAVAILABLE
  // even though the warm path already accepted the very same mount.
  return hasStockPresetComposition(mount, expectedDigest) || declaresStockSkillFilesystemRow(mount)
    ? { mount }
    : { mount: undefined, failure: 'PRESET_MOUNT_STALE' }
}

export async function acquireStockColdPreset(
  presets: StockColdPresetRegistry,
  mounts: StockColdPresetMounts,
  hostContext: { readonly fs: unknown },
  id: string | undefined,
  expectedDigest: string | readonly string[] = STOCK_PRESET_COMPOSITION_DIGESTS.standard,
  report?: (failure: StockColdPresetFailure) => void,
): Promise<{ readonly lease: StockPresetLease; readonly configuration: StockSkillRuntimeConfiguration } | undefined> {
  // Observation only: a reporter that throws must not turn a recoverable
  // refusal into a crash, and must not change which branch is taken.
  const fail = (failure: StockColdPresetFailure): undefined => {
    try {
      report?.(failure)
    } catch {}
    return undefined
  }
  if (id !== 'standard') return fail('PRESET_NOT_STANDARD')
  let lease: StockPresetLease
  try {
    lease = await presets.acquireScope(id)
  } catch {
    return fail('PRESET_SCOPE_UNAVAILABLE')
  }
  let accepted = false
  try {
    const admission = describeStockPresetMount(mounts, hostContext, lease.key, expectedDigest)
    const mount = admission.mount
    if (mount === undefined) return fail(admission.failure ?? 'PRESET_MOUNT_NOT_LIVE')
    const configuration = resolveMountedStockSkillRuntimeConfiguration(mount, {
      ctx: {
        registry: mount.fiber.ctx.registry,
        get: name => name === 'fs' ? hostContext.fs : undefined,
      },
    })
    if (configuration === undefined) return fail('PRESET_CONFIGURATION_UNRESOLVED')
    accepted = true
    return { lease, configuration }
  } finally {
    if (!accepted) await lease[Symbol.asyncDispose]()
  }
}
