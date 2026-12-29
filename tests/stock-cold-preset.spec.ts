import { describe, expect, it, vi } from 'vitest'
import { canonicalJson } from '../src/domain/learn/identity.js'
import { sha256Utf8 } from '../src/domain/observe/hashing.js'
import {
  acquireStockColdPreset,
  currentStockPresetMount,
  type StockColdPresetFailure,
  type StockColdPresetMount,
} from '../src/adapters/dsh-skills/stock-cold-preset.js'

function fixture() {
  const rows = [{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' }]
  const digest = sha256Utf8(canonicalJson(rows))
  const key = {}
  const root = { state: 2, effectiveConfig: {} } as { state: number; effectiveConfig: unknown; parent: { fiber: unknown } }
  root.parent = { fiber: root }
  const fiber = { state: 2, effectiveConfig: {}, parent: { fiber: root } }
  const skill = { state: 2, effectiveConfig: {}, parent: { fiber } }
  const mount = {
    key,
    presetId: 'standard',
    fiber: {
      ...fiber,
      ctx: { registry: { values: () => [{ name: 'skill-filesystem', fibers: [skill] }] } },
    },
    tree: { root: { data: rows } },
  } as unknown as StockColdPresetMount
  // The skill fiber must descend from the exact mount fiber by identity.
  ;(skill.parent as { fiber: unknown }).fiber = mount.fiber
  const mounts = [mount]
  const host = { fs: {}, root: { fiber: root } }
  const release = vi.fn(async () => {})
  const registry = { acquireScope: vi.fn(async () => ({ key, [Symbol.asyncDispose]: release })) }
  return { digest, key, mount, mounts, host, release, registry }
}

describe('cold stock preset generation', () => {
  it('retains only the same-generation stock composition and filesystem fiber', async () => {
    const f = fixture()
    const observed = await acquireStockColdPreset(f.registry, { liveMounts: () => f.mounts }, f.host, 'standard', f.digest)
    expect(observed?.configuration).toMatchObject({
      presetId: 'standard', providerName: 'filesystem', includeDefaultRoots: true,
      usesContextFileSystem: true,
    })
    expect(f.release).not.toHaveBeenCalled()
    await observed?.lease[Symbol.asyncDispose]()
    expect(f.release).toHaveBeenCalledOnce()
  })

  it('keeps the cold generation usable when an upstream release changes the pinned digest', async () => {
    // Regression: the warm path (resolveStockSkillRuntimeConfiguration) already fell
    // back to the structural check, but this cold path still compared digests only.
    // The result was V2_SESSION_PRESET_GENERATION_UNAVAILABLE on every fresh session
    // even though the very same mount was accepted one layer earlier.
    const f = fixture()
    const stale = 'f'.repeat(64)
    const mount = currentStockPresetMount({ liveMounts: () => f.mounts }, f.host, f.key, stale)
    expect(mount).toBe(f.mount)

    const observed = await acquireStockColdPreset(f.registry, { liveMounts: () => f.mounts }, f.host, 'standard', stale)
    expect(observed?.configuration).toMatchObject({ presetId: 'standard', providerName: 'filesystem' })
  })

  it('still refuses a standard preset that no longer declares the stock filesystem plugin', async () => {
    const f = fixture()
    const stripped = {
      ...f.mount,
      tree: { root: { data: [{ id: 'skill-filesystem' }, { name: '@deepseek-ai/something-else' }] } },
    } as unknown as StockColdPresetMount
    expect(currentStockPresetMount({ liveMounts: () => [stripped] }, f.host, f.key, 'f'.repeat(64))).toBeUndefined()
  })

  it('releases a lease when the composition is overridden or the key cannot be matched', async () => {
    const f = fixture()
    // "Overridden" has to mean the composition really changed, not merely that the
    // pinned digest is stale: a stale digest with an intact stock composition is
    // accepted on purpose now (see the digest-fallback regression above).
    const overridden = {
      ...f.mount,
      tree: { root: { data: [{ id: 'skill-filesystem' }, { name: '@deepseek-ai/a-user-patch' }] } },
    } as unknown as StockColdPresetMount
    expect(await acquireStockColdPreset(f.registry, { liveMounts: () => [overridden] }, f.host, 'standard', f.digest))
      .toBeUndefined()
    expect(f.release).toHaveBeenCalledOnce()
    f.registry.acquireScope.mockImplementationOnce(async () => ({ key: {}, [Symbol.asyncDispose]: f.release }))
    expect(await acquireStockColdPreset(f.registry, { liveMounts: () => f.mounts }, f.host, 'standard', f.digest))
      .toBeUndefined()
    expect(f.release).toHaveBeenCalledTimes(2)
  })

  it('names the failing check instead of returning a bare undefined', async () => {
    // Every branch used to return the same undefined, so the caller could only
    // report V2_SESSION_PRESET_GENERATION_UNAVAILABLE. A session then looped once a
    // minute with no way to tell a missing mount from a stale generation.
    const f = fixture()
    const reasons: string[] = []
    const report = (failure: StockColdPresetFailure) => { reasons.push(failure) }

    await acquireStockColdPreset(f.registry, { liveMounts: () => f.mounts }, f.host, 'other', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_NOT_STANDARD')

    const broken = { acquireScope: async () => { throw new Error('no registry') } }
    await acquireStockColdPreset(broken, { liveMounts: () => f.mounts }, f.host, 'standard', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_SCOPE_UNAVAILABLE')

    await acquireStockColdPreset(f.registry, { liveMounts: () => [] }, f.host, 'standard', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_MOUNT_NOT_LIVE')

    // Ambiguity means two mounts claim the SAME generation key. An older
    // generation that merely still lives somewhere in the Host is normal and
    // must not reject the one we leased.
    const duplicated = [f.mount, { ...f.mount }]
    await acquireStockColdPreset(f.registry, { liveMounts: () => duplicated }, f.host, 'standard', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_MOUNT_AMBIGUOUS')

    await acquireStockColdPreset(f.registry, { liveMounts: () => f.mounts }, f.host, 'standard', f.digest, report)
    expect(reasons.length).toBe(4)

    const otherScope = { acquireScope: async () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }) }
    await acquireStockColdPreset(otherScope, { liveMounts: () => f.mounts }, f.host, 'standard', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_MOUNT_STALE')

    const empty = {
      ...f.mount,
      fiber: { ...f.mount.fiber, ctx: { registry: { values: () => [] } } },
    } as unknown as StockColdPresetMount
    await acquireStockColdPreset(f.registry, { liveMounts: () => [empty] }, f.host, 'standard', f.digest, report)
    expect(reasons.at(-1)).toBe('PRESET_CONFIGURATION_UNRESOLVED')
  })

  it('still refuses the generation when the failure reporter throws', async () => {
    const f = fixture()
    const observed = await acquireStockColdPreset(
      f.registry,
      { liveMounts: () => [] },
      f.host,
      'standard',
      f.digest,
      () => { throw new Error('reporter exploded') },
    )
    expect(observed).toBeUndefined()
  })
  it('keeps admitting the leased generation while older generations are still retained', () => {
    // Regression: this used to require the Host to hold exactly one standard
    // mount, so a single older Session keeping its generation alive made every
    // new Session fail with PRESET_MOUNT_AMBIGUOUS every 30-60 seconds. A
    // retired generation is normal, not corruption.
    const f = fixture()
    expect(currentStockPresetMount({ liveMounts: () => f.mounts }, f.host, f.key, f.digest)).toBe(f.mount)
    f.mounts.push({ ...f.mount, key: {} })
    expect(currentStockPresetMount({ liveMounts: () => f.mounts }, f.host, f.key, f.digest)).toBe(f.mount)
  })

  it('still refuses when two mounts claim the very same generation key', () => {
    const f = fixture()
    const duplicated = [f.mount, { ...f.mount }]
    expect(currentStockPresetMount({ liveMounts: () => duplicated }, f.host, f.key, f.digest)).toBeUndefined()
  })
})
