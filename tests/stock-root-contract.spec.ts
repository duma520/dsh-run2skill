import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/domain/learn/identity.js'
import { sha256Utf8 } from '../src/domain/observe/hashing.js'
import {
  STOCK_DSH_BASELINE_COMMIT,
  STOCK_DSH_RC3_BASELINE_COMMIT,
  STOCK_PRESET_COMPOSITION_DIGESTS,
  StockDshRootContractResolver,
  StockSkillRuntimeConfigurationCache,
  declaresStockSkillFilesystemRow,
  deriveStockResolutionContractDigest,
  resolveStockSkillRuntimeConfiguration,
  type StockSkillRuntimeConfiguration,
} from '../src/adapters/dsh-skills/stock-root-contract.js'
import { RootBindingV2Schema } from '../src/domain/review/index.js'

const workspace = resolve('stock-contract-workspace')
const dshHome = resolve('stock-contract-dsh-home')

function configuration(
  overrides: Partial<StockSkillRuntimeConfiguration> = {},
): StockSkillRuntimeConfiguration {
  return {
    profile: 'web',
    presetId: 'standard',
    providerName: 'filesystem',
    includeDefaultRoots: true,
    customSkillDirs: [],
    ...overrides,
  }
}

describe('stock DSH root contract', () => {
  it('rejects a directory transition during asynchronous configuration capture', async () => {
    const events: Array<{ type: string }> = []
    const agent = { session: { snapshotEvents: () => events } }
    const observed = Promise.withResolvers<StockSkillRuntimeConfiguration>()
    const cache = new StockSkillRuntimeConfigurationCache(async () => await observed.promise)
    const capture = cache.capture(agent)
    events.push({ type: 'working-directory/change' })
    observed.resolve(configuration())
    await expect(capture).resolves.toBeUndefined()
    expect(cache.get(agent)).toBeUndefined()
  })

  it('invalidates cached permissions immediately after a Session directory transition', async () => {
    const events: Array<{ type: string }> = []
    const agent = { ctx: {}, session: { snapshotEvents: () => events } }
    const cache = new StockSkillRuntimeConfigurationCache(async () => configuration())
    expect(await cache.capture(agent)).toBeDefined()
    events.push({ type: 'working-directory/change' })
    expect(cache.get(agent)).toBeUndefined()
    expect(await cache.capture(agent)).toBeUndefined()
  })

  it('invalidates a cached configuration when authoritative recapture becomes unsupported', async () => {
    const agent = { ctx: {} }
    let mounted = true
    const expected = configuration()
    const cache = new StockSkillRuntimeConfigurationCache(async candidate => (
      candidate === agent && mounted ? expected : undefined
    ))

    await expect(cache.capture(agent)).resolves.toEqual(expected)
    mounted = false

    await expect(cache.capture(agent)).resolves.toBeUndefined()
    expect(cache.get(agent)).toBeUndefined()
    cache.release(agent)
    expect(cache.get(agent)).toBeUndefined()
  })

  it('pins the rc.1 and rc.3 baselines and exact standard preset digests', () => {
    expect(STOCK_DSH_BASELINE_COMMIT).toBe('66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db')
    expect(STOCK_DSH_RC3_BASELINE_COMMIT).toBe('38a6a5c965aa99ab525161efb7cc5cf1fe62fced')
    expect(STOCK_PRESET_COMPOSITION_DIGESTS).toEqual({
      standard: [
        'ee7045e0f3df05c92f00900aa25f288778ca1e81bdaa35d4e151f1513fce3e16',
        '6ef17d769662784848918287d7b115566a080e8a89a0e8683075e21be6fdcdd7',
      ],
    })
  })

  it('derives the exact filesystem configuration from the stock fiber mounted for one Agent generation', async () => {
    const configuredHome = resolve('configured-dsh-home')
    const configuredAgentsHome = resolve('configured-agents-home')
    const configuredBundledSkillDir = resolve('configured-bundled-skills')
    const customRoot = resolve('custom-skills')
    type Fiber = { parent: { fiber: Fiber }; state: number; effectiveConfig: unknown }
    const root = { state: 2, effectiveConfig: {} } as Fiber
    root.parent = { fiber: root }
    const mount = { parent: { fiber: root }, state: 2, effectiveConfig: {} } as Fiber
    const filesystem = {
      parent: { fiber: mount },
      state: 2,
      effectiveConfig: {
        providerName: 'renamed-filesystem',
        includeDefaultRoots: false,
        dshHome: configuredHome,
        agentsHome: configuredAgentsHome,
        bundledSkillDir: configuredBundledSkillDir,
        customSkillDirs: [customRoot],
      },
    } as Fiber
    const agent = {
      ctx: {
        registry: {
          values: () => [{ name: 'skill-filesystem', fibers: [filesystem] }],
        },
      },
    }
    const mounts = {
      standingMountFor: (ctx: object) => ctx === agent.ctx
        ? { presetId: 'standard', fiber: mount, tree: { root: { data: [{ id: 'skill-filesystem' }] } } }
        : undefined,
    }

    const fixtureDigest = sha256Utf8(canonicalJson([{ id: 'skill-filesystem' }]))
    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent, fixtureDigest)).resolves.toBeDefined()
    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent, '0'.repeat(64))).resolves.toBeUndefined()

    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent)).resolves.toEqual({
      profile: 'web',
      presetId: 'standard',
      providerName: 'renamed-filesystem',
      includeDefaultRoots: false,
      customSkillDirs: [customRoot],
      configuredDshHome: configuredHome,
      configuredAgentsHome,
      configuredBundledSkillDir,
    })
    const duplicate = { parent: { fiber: mount }, state: 2, effectiveConfig: {} } as Fiber
    await expect(resolveStockSkillRuntimeConfiguration(mounts, {
      ctx: { registry: { values: () => [{ name: 'skill-filesystem', fibers: [filesystem, duplicate] }] } },
    })).resolves.toBeUndefined()
    await expect(resolveStockSkillRuntimeConfiguration({ standingMountFor: () => undefined }, agent))
      .resolves.toBeUndefined()

    await expect(resolveStockSkillRuntimeConfiguration({ standingMountFor: () => ({ presetId: 'standard', fiber: mount }) }, {
      ...agent,
      ctx: { ...agent.ctx, get: name => name === 'fs' ? {} : undefined },
    })).resolves.toMatchObject({ usesContextFileSystem: true })

    filesystem.state = 0
    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent)).resolves.toBeUndefined()
    filesystem.state = 2
    filesystem.effectiveConfig = undefined
    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent)).resolves.toBeUndefined()
  })

  it('finds the plugin inside the shipped preset shape: insert[].config.plugins[]', () => {
    // 这是本机 app.asar 里 standard.patch.yml 的真实结构（7363 字节，第 42-46 行）：
    //   - insert:
    //       - id: preset-standard
    //         name: '@deepseek-ai/dsh-agent-preset'
    //         config:
    //           plugins:
    //             - id: skill-filesystem
    //               name: '@deepseek-ai/dsh-skill-filesystem'
    // 只沿 insert 递归会漏掉它 —— 那正是「结构兜底从没生效、baseline 一直 False」的原因。
    const shipped = [{
      insert: [{
        id: 'preset-standard',
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          id: 'standard',
          order: 1,
          plugins: [
            { id: 'persona', name: '@deepseek-ai/dsh-persona' },
            { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [] } },
          ],
        },
      }],
    }]
    expect(declaresStockSkillFilesystemRow({ presetId: 'standard', tree: { root: { data: shipped } } } as never)).toBe(true)

    // 同一形状里把那个插件换掉，就必须拒绝 —— 否则等于对陌生形态放行。
    const withoutPlugin = [{
      insert: [{
        name: '@deepseek-ai/dsh-agent-preset',
        config: { plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] },
      }],
    }]
    expect(declaresStockSkillFilesystemRow({ presetId: 'standard', tree: { root: { data: withoutPlugin } } } as never)).toBe(false)

    // 顶层只是一行 id 别名（没有 name、也没有 config.plugins）不能被当证据。
    expect(declaresStockSkillFilesystemRow({
      presetId: 'standard',
      tree: { root: { data: [{ insert: [{ id: 'skill-filesystem' }] }] } },
    } as never)).toBe(false)
  })

  it('falls back to the structural check when an upstream preset edit breaks the pinned digest', async () => {
    // 这段回归对应 2026-11-28 的真实故障：DSH 升到 0.2.3-alpha.2 后 standard preset
    // 的组合变了，写死的两个摘要都对不上，于是每个会话都在 captureRootConfiguration
    // 抛 V2_ROOT_CONFIGURATION_UNAVAILABLE，整条学习链路一条 Skill 都产不出来。
    type Fiber = { parent: { fiber: Fiber }; state: number; effectiveConfig: unknown }
    const root = { state: 2, effectiveConfig: {} } as Fiber
    root.parent = { fiber: root }
    const mount = { parent: { fiber: root }, state: 2, effectiveConfig: {} } as Fiber
    const filesystem = {
      parent: { fiber: mount },
      state: 2,
      effectiveConfig: { providerName: 'filesystem', includeDefaultRoots: true, customSkillDirs: [] },
    } as Fiber
    const agent = {
      ctx: { registry: { values: () => [{ name: 'skill-filesystem', fibers: [filesystem] }] } },
    }
    const rows = [
      { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset' },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    ]
    const mounts = {
      standingMountFor: () => ({ presetId: 'standard', fiber: mount, tree: { root: { data: rows } } }),
    }

    // 摘要对不上 —— 正是升级后的状态 —— 但组合里还有那个插件，所以仍然认。
    await expect(resolveStockSkillRuntimeConfiguration(mounts, agent, '0'.repeat(64)))
      .resolves.toMatchObject({ presetId: 'standard', providerName: 'filesystem' })

    // 组合里没有 skill-filesystem 行时必须拒绝：这时认下来就等于对陌生形态放行。
    const withoutPlugin = {
      standingMountFor: () => ({
        presetId: 'standard',
        fiber: mount,
        tree: { root: { data: [{ id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset' }] } },
      }),
    }
    await expect(resolveStockSkillRuntimeConfiguration(withoutPlugin, agent, '0'.repeat(64)))
      .resolves.toBeUndefined()

    // 真实 preset 文件把条目裹在 `insert` 里（standard.patch.yml 就是
    // `- insert: [ { id, name, config } ]`），所以要能从嵌套里找到。
    const nested = {
      standingMountFor: () => ({
        presetId: 'standard',
        fiber: mount,
        tree: {
          root: {
            data: [{
              insert: [{
                id: 'skill-filesystem',
                name: '@deepseek-ai/dsh-skill-filesystem',
                config: { customSkillDirs: [] },
              }],
            }],
          },
        },
      }),
    }
    await expect(resolveStockSkillRuntimeConfiguration(nested, agent, '0'.repeat(64)))
      .resolves.toMatchObject({ presetId: 'standard' })

    // preset 名字不是 standard 时同样拒绝，避免拿别的 preset 冒充。
    const otherPreset = {
      standingMountFor: () => ({ presetId: 'minimal', fiber: mount, tree: { root: { data: rows } } }),
    }
    await expect(resolveStockSkillRuntimeConfiguration(otherPreset, agent, '0'.repeat(64)))
      .resolves.toBeUndefined()
  })

  it('accepts only the versioned RootBindingV2 stock contract facts', () => {
    const value = {
      state: 'EXISTING' as const,
      scope: 'PROJECT' as const,
      expectedProvider: 'filesystem',
      expectedSource: 'project-dsh' as const,
      resolverVersion: 'stock-root-resolver-v2',
      rootContractVersion: 'stock-dsh-web-default-roots-v1',
      resolutionContractDigest: 'a'.repeat(64),
      declaredRootPath: join(workspace, '.dsh', 'skills'),
      canonicalRootPath: join(workspace, '.dsh', 'skills'),
      rootIdentityDigest: 'b'.repeat(64),
    }

    expect(RootBindingV2Schema.parse(value)).toEqual(value)
    expect(RootBindingV2Schema.safeParse({
      ...value,
      observationDigest: 'c'.repeat(64),
    }).success).toBe(false)
    expect(RootBindingV2Schema.safeParse({ ...value, expectedProvider: 'run2skill' }).success).toBe(false)
    expect(RootBindingV2Schema.safeParse({ ...value, rootContractVersion: 'future-contract' }).success).toBe(false)
  })

  it('resolves only the fixed stock PROJECT and USER default roots', () => {
    const resolver = new StockDshRootContractResolver({
      environment: { DSH_HOME: dshHome },
      homeDirectory: () => resolve('unused-home'),
    })

    const project = resolver.resolve({
      scope: 'PROJECT',
      configuration: configuration(),
      workspaceBinding: { workspaceId: 'workspace-1', canonicalPath: workspace },
    })
    const user = resolver.resolve({ scope: 'USER', configuration: configuration() })

    expect(project).toMatchObject({
      status: 'SUPPORTED',
      baselineCommit: STOCK_DSH_BASELINE_COMMIT,
      expectedProvider: 'filesystem',
      expectedSource: 'project-dsh',
      declaredRootPath: join(workspace, '.dsh', 'skills'),
    })
    expect(user).toMatchObject({
      status: 'SUPPORTED',
      baselineCommit: STOCK_DSH_BASELINE_COMMIT,
      expectedProvider: 'filesystem',
      expectedSource: 'user-dsh',
      declaredRootPath: join(dshHome, 'skills'),
      dshHome: { resolutionKind: 'ENVIRONMENT', declaredPath: dshHome },
    })
    if (project.status !== 'SUPPORTED') throw new Error('PROJECT contract must be supported')
    expect(deriveStockResolutionContractDigest(project, {
      kind: 'WORKSPACE', workspaceId: 'workspace-1', canonicalPath: workspace,
    })).toMatch(/^[a-f0-9]{64}$/u)
  })

  it.each([
    ['wrong profile', { profile: 'tui' }],
    ['custom preset', { presetId: 'mine' }],
    ['preset without the filesystem provider', { presetId: 'minimal' }],
    ['renamed provider', { providerName: 'renamed-filesystem' }],
    ['defaults disabled', { includeDefaultRoots: false }],
    ['custom roots', { customSkillDirs: [resolve('custom-skills')] }],
  ] as const)('fails closed for %s', (_label, override) => {
    const resolver = new StockDshRootContractResolver({
      environment: { DSH_HOME: dshHome },
      homeDirectory: () => resolve('unused-home'),
    })

    expect(resolver.resolve({
      scope: 'PROJECT',
      configuration: configuration(override),
      workspaceBinding: { workspaceId: 'workspace-1', canonicalPath: workspace },
    })).toEqual({ status: 'UNSUPPORTED', code: 'ROOT_CONTRACT_UNSUPPORTED' })
  })

  it('accepts the rc.3 preset Skill directory while keeping both default write targets', () => {
    const stockPresetSkillDir = resolve('stock-agent-preset', 'skills')
    const resolver = new StockDshRootContractResolver({ environment: { DSH_HOME: dshHome } })
    const config = configuration({ stockPresetSkillDir, customSkillDirs: [stockPresetSkillDir] })
    const workspaceBinding = { workspaceId: 'workspace-1', canonicalPath: workspace }
    expect(resolver.resolve({ scope: 'PROJECT', configuration: config, workspaceBinding })).toMatchObject({
      status: 'SUPPORTED',
      baselineCommit: STOCK_DSH_RC3_BASELINE_COMMIT,
      expectedSource: 'project-dsh',
      declaredRootPath: join(workspace, '.dsh', 'skills'),
    })
    expect(resolver.resolve({ scope: 'USER', configuration: config })).toMatchObject({
      status: 'SUPPORTED',
      baselineCommit: STOCK_DSH_RC3_BASELINE_COMMIT,
      expectedSource: 'user-dsh',
      declaredRootPath: join(dshHome, 'skills'),
    })
    for (const customSkillDirs of [[], [resolve('other-skills')], [stockPresetSkillDir, resolve('other-skills')]]) {
      expect(resolver.resolve({
        scope: 'USER',
        configuration: { ...config, customSkillDirs },
      })).toEqual({ status: 'UNSUPPORTED', code: 'ROOT_CONTRACT_UNSUPPORTED' })
    }
  })

  it('uses the stock provider explicit DSH Home before the environment', () => {
    const configuredHome = resolve('configured-home')
    const resolver = new StockDshRootContractResolver({
      environment: { DSH_HOME: dshHome },
      homeDirectory: () => resolve('unused-home'),
    })

    expect(resolver.resolve({
      scope: 'USER',
      configuration: configuration({ configuredDshHome: configuredHome }),
    })).toMatchObject({
      status: 'SUPPORTED',
      declaredRootPath: join(configuredHome, 'skills'),
      dshHome: { resolutionKind: 'CONFIGURATION', declaredPath: configuredHome },
    })
  })

  it('fails USER closed when the provider environment witness drifts after mount', () => {
    const environment: Record<string, string | undefined> = { DSH_HOME: dshHome }
    const resolver = new StockDshRootContractResolver({
      environment,
      currentEnvironment: () => environment,
      homeDirectory: () => resolve('unused-home'),
    })
    environment.DSH_HOME = resolve('drifted-dsh-home')

    expect(resolver.resolve({ scope: 'USER', configuration: configuration() }))
      .toEqual({ status: 'UNSUPPORTED', code: 'ROOT_CONTRACT_UNSUPPORTED' })
    expect(resolver.resolve({
      scope: 'USER',
      configuration: configuration({ configuredDshHome: resolve('configured-home') }),
    })).toMatchObject({ status: 'SUPPORTED', dshHome: { resolutionKind: 'CONFIGURATION' } })
  })

  it('fails closed when PROJECT has no exact Workspace binding', () => {
    const resolver = new StockDshRootContractResolver({
      environment: {},
      homeDirectory: () => resolve('home'),
    })

    expect(resolver.resolve({ scope: 'PROJECT', configuration: configuration() }))
      .toEqual({ status: 'UNSUPPORTED', code: 'WORKSPACE_BINDING_UNAVAILABLE' })
  })
})
