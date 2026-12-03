import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync } from 'node:fs'
import { access, link, lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { withSkillWriteLock } from './import-commit.mjs'
import { problem } from './import-files.mjs'
import { FAMILY_MARKER, parseFamilyMarker } from './import-family.mjs'
import { listFamilies, getFamily } from './local-families.mjs'
import { inspectRemoval, listRemovedSkills, removeSkill, restoreSkill } from './removal.mjs'
import { findManagementPreset, isManagementSelection, mergeManagementViews, withManagementScope } from './management-view.mjs'

// The Desktop host doesn't export the shell tools' DSH_INSTALL_DIR. A CLI
// host can run from npm or a checkout. In both cases prefer the host's exact
// modules: dsh-scope's keys and Cordis plugin callbacks are instance-specific.
const localRequire = createRequire(import.meta.url)
const anchors = [
  process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
  process.resourcesPath && join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'),
  ...Object.keys(localRequire.cache).filter(path => /[/\\]@deepseek-ai[/\\]dsh(?:-skill(?:-filesystem)?|-agent-preset-registry)?[/\\]/.test(path)),
  process.argv[1],
].filter(path => path && isAbsolute(path) && existsSync(path))
const hostResolvers = [...new Set(anchors.map(path => realpathSync(path)))].map(path => createRequire(path))

function hostModulePath(name) {
  for (const from of [...hostResolvers, localRequire]) {
    try { return from.resolve(name) } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    }
  }
}

export function hostRequire(name) {
  const path = hostModulePath(name)
  if (path) return localRequire(path)
  throw new Error(`无法从运行中的 DeepSeek Harness 安装目录加载 ${name}。`)
}

const filesystem = hostRequire('@deepseek-ai/dsh-skill-filesystem')
const { FileSystemSkillProvider } = filesystem
const { scopeChainOf, scopeOf } = hostRequire('@deepseek-ai/dsh-scope')
const { canonicalizeWatchPath, expandHomePath, resolveAgentsHome, resolveDshHome } = hostRequire('@deepseek-ai/dsh-home-paths')
const z = hostRequire('@deepseek-ai/schemastery')
const yaml = hostRequire('yaml')

export const Config = z.object({
  customDirectories: z.array(z.object({ path: z.string().min(1), label: z.string() })).default([]).volatile(),
})

const CUSTOM_PROVIDER = 'dsh-skill-manager-directories'
const CREATOR_PROVIDER = 'dsh-skill-manager'
const ACTIVE = 2 // Cordis FiberState.ACTIVE (a TypeScript const enum).
const FLAG = 'disable-model-invocation'
const noop = () => {}
const USER_SOURCES = new Set(['user-dsh', 'user-agents', 'project-dsh', 'project-agents'])
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const coldPreset = Symbol('cold session preset')

export function coldSkillView(preset) { return { [coldPreset]: preset } }

export function registerCreatorSkill(ctx) {
  ctx.skills.registerProvider(control => new FileSystemSkillProvider(ctx, control, {
    providerName: CREATOR_PROVIDER, includeDefaultRoots: false, watch: false,
    bundledSkillDir: fileURLToPath(new URL('./skills/', import.meta.url)),
  }))
}

function shippedRoot(name, directory) {
  const manifest = hostModulePath(`${name}/package.json`)
  return manifest && join(dirname(realpathSync(manifest)), directory)
}

// Standard and Creator mount the first root as `custom`. Packaged providers
// (including third-party plugins) all use `bundled`, so that label alone is
// insufficient to identify Office or the official experimental badge bundle.
const presetSkills = shippedRoot('@deepseek-ai/dsh-agent-preset', 'skills')
const officeAssets = shippedRoot('@deepseek-ai/dsh-skill-office', 'assets')
const badgeBundle = '@deepseek-ai/dsh-experimental-badge-skill-bundle'
const officialCatalog = hostModulePath('@deepseek-ai/dsh-official-bundles')
const badgeAssets = officialCatalog && localRequire(officialCatalog).EXPERIMENTAL_BUNDLES?.has(badgeBundle)
  && shippedRoot('@deepseek-ai/dsh-skill-badge', 'assets')
const cardRegistrations = [
  ['@deepseek-ai/dsh-plugin-recommendations', 'dsh-official-plugins', 'official-plugins'],
  ['@deepseek-ai/dsh-creation-recommendations', 'dsh-personalized-pages', 'personalized-pages'],
]

function id(prefix, ...values) {
  const digest = createHash('sha256').update(JSON.stringify(values)).digest('base64url')
  return `${prefix}-${digest}`
}

function skillId(skill) {
  const base = skill.resourceBase
  return id('skill', skill.name, skill.provider, skill.source, skill.path, base?.kind,
    base?.path ?? base?.url ?? base?.description)
}

function dirId(source, path) {
  return id(`dir-${source}`, path)
}

function configured(config) {
  const field = config?.customDirectories
  return (typeof field?.get === 'function' ? field.get() : field) ?? []
}

function missing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

function relativeChild(parent, path) {
  const part = relative(parent, path)
  if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) return undefined
  return part
}

function displayPath(path) {
  const home = homedir()
  if (path === home) return '~'
  const part = relativeChild(home, path)
  return part === undefined ? path : `~/${part.split(sep).join('/')}`
}

function activeFibers(ctx, pluginName) {
  // Third-party entry loaders can evaluate a second copy of a module. Its
  // exact Loader entry name identifies that copy as well.
  return [...ctx.registry.values()].flatMap(runtime => [...runtime.fibers]).filter(fiber =>
    fiber.state === ACTIVE && (fiber.entry?.options?.name === `@deepseek-ai/dsh-${pluginName}`
      || (pluginName === filesystem.name ? fiber.runtime.callback === filesystem.apply : fiber.runtime.name === pluginName)))
}

// One companion per native filesystem layer. An unscoped provider alone
// would lose to a scoped personal skill regardless of the native custom rank.
function mountDirectories(ctx, config) {
  const mounts = new Map()
  const closing = new Set()
  let disposed = false

  function retire(provider) {
    if (!provider) return
    const ended = provider.dispose()
    closing.add(ended)
    void ended.then(() => closing.delete(ended), error => {
      closing.delete(ended)
      ctx.logger.warn(String(error))
    })
  }

  function mount(fiber) {
    const familyContexts = new WeakMap()
    const state = { fiber, fibers: [fiber], paths: [], provider: null, controller: null, control: null, families: new Map(),
      familyContext: candidate => familyContexts.get(candidate.locator) ?? fiber.ctx }
    async function familyList(options) {
      const combined = { candidates: [], complete: true }
      const rootsSeen = new Set()
      for (const source of state.fibers) {
        const candidates = await familyRoots(source, source === fiber ? state.paths : [], options.cwd)
        const roots = candidates.filter(root => {
          const key = JSON.stringify([root.source, root.path])
          if (rootsSeen.has(key)) return false
          rootsSeen.add(key)
          return true
        })
        const found = await listFamilies(source.ctx, roots, options, filesystem)
        if (!found.complete) combined.complete = false
        for (const skill of found.candidates) {
          familyContexts.set(skill.locator, source.ctx)
          combined.candidates.push(skill)
        }
      }
      return combined
    }
    state.familyList = familyList
    const release = fiber.ctx.skills.registerProvider(control => {
      state.control = control
      control.signal.addEventListener('abort', () => {
        state.controller?.abort()
        retire(state.provider)
      }, { once: true })
      return {
        name: CUSTOM_PROVIDER,
        async list(options) {
          const [direct, families] = await Promise.all([state.provider?.list(options) ?? [], familyList(options)])
          const plain = observation(direct)
          const nested = new Set(families.candidates.map(skill => skill.locator.path))
          // A collection with its own root SKILL.md also has a plain candidate
          // in the native provider. Its family policy must apply to both views.
          for (const skill of families.candidates) {
            const part = relativeChild(skill.family.sourceRoot, skill.locator.path)
            if (part && part.split(sep).length <= 2) skill.rank -= 0.25
          }
          state.families.delete(options.cwd)
          state.families.set(options.cwd, families)
          if (state.families.size > 32) state.families.delete(state.families.keys().next().value)
          return { candidates: [...plain.candidates.filter(skill => !nested.has(skill.locator.path)), ...families.candidates],
            complete: plain.complete && families.complete }
        },
        async get(candidate, options) {
          if (candidate.family) return getFamily(state.familyContext(candidate), candidate, options, filesystem)
          return state.provider?.get(candidate, options)
        },
      }
    })
    return Object.assign(state, { release })
  }

  function reconcile() {
    if (disposed) return
    const byScope = new Map(), all = new Map()
    for (const fiber of activeFibers(ctx, filesystem.name)) {
      const key = scopeOf(fiber.ctx)
      if (!all.has(key)) all.set(key, [])
      all.get(key).push(fiber)
      const first = byScope.get(key)
      const hasDefaults = fiber.effectiveConfig?.includeDefaultRoots !== false
      if (!first || (first.effectiveConfig?.includeDefaultRoots === false && hasDefaults)) byScope.set(key, fiber)
    }
    for (const [key, state] of mounts) {
      if (byScope.get(key) === state.fiber) continue
      state.release()
      mounts.delete(key)
    }
    const configuredPaths = configured(config).map(dir => dir.path)
    for (const [key, fiber] of byScope) {
      // An isolated native provider has no manager-owned directories. Its
      // control still lets a refresh invalidate the native provider's cache.
      const paths = fiber.effectiveConfig?.includeDefaultRoots === false ? [] : configuredPaths
      let state = mounts.get(key)
      if (!state) {
        state = mount(fiber)
        mounts.set(key, state)
      }
      state.fibers = all.get(key)
      if (isDeepStrictEqual(state.paths, paths)) continue
      const controller = new AbortController()
      const provider = paths.length ? new FileSystemSkillProvider(fiber.ctx, {
        signal: controller.signal, invalidate: state.control.invalidate,
      }, { ...fiber.effectiveConfig, bundledSkillDir: undefined, includeDefaultRoots: false,
        providerName: CUSTOM_PROVIDER, customSkillDirs: paths }) : null
      const previous = state.provider
      state.controller?.abort()
      Object.assign(state, { provider, paths, controller })
      retire(previous)
      state.control.invalidate()
    }
  }

  ctx.on('internal/status', fiber => {
    if (fiber.runtime?.callback === filesystem.apply || fiber.entry?.options?.name === '@deepseek-ai/dsh-skill-filesystem') reconcile()
  }, { global: true })
  ctx.on('loader/volatile-update', reconcile)
  ctx.on('fs/observed', (target, _observation, actor) => {
    if (actor?.name !== 'write' && actor?.name !== 'edit') return
    for (const { provider, families, control } of mounts.values()) {
      provider?.observeHostMutation(target.displayPath)
      if ([...families.values()].some(list => list.candidates.some(skill => within(skill.family.root, target.displayPath)))) control.invalidate()
    }
  })
  ctx.effect(() => async () => {
    disposed = true
    for (const state of mounts.values()) state.release()
    mounts.clear()
    await Promise.allSettled([...closing])
  }, 'skill manager custom directories')
  reconcile()
  return {
    reconcile,
    invalidate(scope) {
      // In 0.2.3 a single registered provider control invalidates the entire
      // registry cache. Access only a control visible to this viewing scope.
      for (const key of [...scopeChainOf(scope), undefined]) {
        const state = mounts.get(key)
        if (state) { state.control.invalidate(); break }
      }
    },
    get(key) { return mounts.get(key) },
  }
}

export async function projectRoot(cwd, ctx) {
  const fs = ctx.get('fs')
  for (let path = cwd; ; path = dirname(path)) {
    try {
      const marker = join(path, '.git')
      if (fs ? await fs.stat(await fs.resolve(marker)) : await stat(marker)) return path
    } catch { /* DSH skips inaccessible .git candidates. */ }
    if (dirname(path) === path) return cwd
  }
}

async function familyRoots(fiber, managed, cwd) {
  const config = fiber.effectiveConfig ?? {}
  const roots = (config.customSkillDirs ?? []).map(path => ({ path, source: 'custom', rank: 300 }))
  if (config.includeDefaultRoots !== false) {
    roots.push(...managed.map(path => ({ path, source: 'custom', rank: 300, includeDirect: true })),
      { path: join(resolveDshHome(config.dshHome), 'skills'), source: 'user-dsh', rank: 400 },
      { path: join(resolveAgentsHome(config.agentsHome), 'skills'), source: 'user-agents', rank: 500 })
    if (cwd) {
      const project = await projectRoot(resolve(cwd), fiber.ctx)
      roots.unshift({ path: join(project, '.dsh/skills'), source: 'project-dsh', rank: 100 },
        { path: join(project, '.agents/skills'), source: 'project-agents', rank: 200 })
    }
  }
  const bundled = config.bundledSkillDir ?? (config.includeDefaultRoots !== false ? process.env.DSH_BUNDLED_SKILL_DIR : undefined)
  if (bundled) roots.push({ path: bundled, source: 'bundled', rank: 600 })
  return roots
}

async function writableDirectory(path, allowMissing) {
  for (let current = path; ; current = dirname(current)) {
    try {
      const info = await lstat(current)
      if (!info.isDirectory()) return false
      await access(current, constants.W_OK | constants.X_OK)
      return true
    } catch (error) {
      if (!allowMissing || !missing(error) || dirname(current) === current) return false
    }
  }
}

async function directory(kind, source, label, path, pretty) {
  const canonical = await canonicalizeWatchPath(path).catch(() => resolve(path))
  const info = await stat(path).catch(() => null)
  const exists = info?.isDirectory() === true
  const writable = (kind === 'personal' || kind === 'custom') && await writableDirectory(path, kind === 'personal')
  return {
    id: dirId(source, canonical), kind, source, label, path, displayPath: pretty ?? displayPath(path),
    exists, writable, removable: kind === 'custom',
  }
}

async function directoriesFor(cwd, fibers, extra) {
  const result = new Map()
  const reserved = new Set()
  for (const fiber of fibers) {
    const config = fiber.effectiveConfig ?? {}
    for (const path of config.customSkillDirs ?? []) reserved.add(resolve(path))
    const bundled = config.bundledSkillDir ?? (config.includeDefaultRoots !== false ? process.env.DSH_BUNDLED_SKILL_DIR : undefined)
    if (bundled) reserved.add(resolve(bundled))
    if (config.includeDefaultRoots === false) continue
    const root = cwd && await projectRoot(cwd, fiber.ctx)
    const rows = await Promise.all([
      directory('personal', 'user-dsh', 'DSH 个人目录', join(resolveDshHome(config.dshHome), 'skills')),
      ...(root ? [
        directory('project', 'project-dsh', '项目 DSH 目录', join(root, '.dsh/skills'), '.dsh/skills'),
        directory('project', 'project-agents', '项目共享目录', join(root, '.agents/skills'), '.agents/skills'),
      ] : []),
      directory('shared', 'user-agents', '个人共享目录', join(resolveAgentsHome(config.agentsHome), 'skills')),
    ])
    for (const row of rows) result.set(row.id, row)
  }
  const hasDefaults = [...result.values()].some(row => row.kind === 'personal')
  for (const { path, label } of extra) {
    const row = await directory('custom', 'custom', label || basename(path), path)
    // Configuration can still be removed when this preset has no filesystem.
    if (!hasDefaults) row.writable = false
    result.set(row.id, row)
  }
  return { directories: [...result.values()], reserved }
}

// Check the discovered locator too. DSH can follow bundle and file symlinks
// for reads. Only edit an ordinary entry still belonging to this local root.
async function editableFile(dir, locator, reportedPath, family) {
  if (!dir || !locator || !reportedPath) return null
  const part = relativeChild(dir.path, locator)
  if (!part) return null
  const pieces = part.split(sep)
  if (!family && !(pieces.length === 1 && pieces[0].endsWith('.md') || pieces.length === 2 && pieces[1] === 'SKILL.md')) return null
  try {
    const [root, path, info] = await Promise.all([realpath(dir.path), realpath(locator), lstat(dir.path)])
    if (!info.isDirectory() || path !== join(root, part) || path !== await realpath(reportedPath)) return null
    if (family && (family.sourceRoot !== root || !within(root, family.root) || !within(family.root, family.memberRoot)
      || path !== join(family.memberRoot, 'SKILL.md'))) return null
    if (!(await lstat(path)).isFile()) return null
    await Promise.all([access(root, constants.W_OK | constants.X_OK), access(path, constants.W_OK),
      access(dirname(path), constants.W_OK | constants.X_OK)])
    const familyLock = family?.markerId ?? family?.markerTemplate?.id
    return { root, path, ...(familyLock && { lockRoot: dirname(family.root), lockName: familyLock }) }
  } catch { return null }
}

function matchesDirectory(candidate, dir) {
  if (dir.source !== candidate.source || (dir.kind === 'custom' && candidate.provider !== CUSTOM_PROVIDER)) return false
  if (candidate.family) return dir.id === dirId(candidate.source, candidate.family.sourceRoot)
  const part = relativeChild(dir.path, candidate.locator.path)?.split(sep)
  return part?.length === 1 || (part?.length === 2 && part[1] === 'SKILL.md')
}

function observation(output) {
  return Array.isArray(output) ? { candidates: output, complete: true } : output
}

function reader(ctx, config) {
  return new FileSystemSkillProvider(ctx, { signal: new AbortController().signal, invalidate: noop }, { ...config, watch: false })
}

function visibleFibers(ctx, name, scope) {
  const chain = [...scopeChainOf(scope), undefined]
  return activeFibers(ctx, name).filter(fiber => chain.includes(scopeOf(fiber.ctx)))
    .sort((a, b) => chain.indexOf(scopeOf(a.ctx)) - chain.indexOf(scopeOf(b.ctx)))
}

function excludedSkills(ctx, scope) {
  return new Set(visibleFibers(ctx, 'tool-skill', scope)[0]?.effectiveConfig?.excludedSkills ?? [])
}

function canCreateFile(ctx, scope) {
  const tools = ctx.get('tools')
  try {
    if (tools.get('write', scope) || tools.get('apply_patch', scope)) return true
    if (!tools.get('run_code', scope)) return false
    // Program-only roots expose one direct entry. Check the native filesystem
    // contribution in that scope for the write or create-file patch binding.
    return visibleFibers(ctx, 'tool-fs', scope).some(({ effectiveConfig: fs }) =>
      fs.write !== false || (fs.applyPatch ?? fs.edit) !== false)
  } catch (error) {
    if (error.code === 'TOOL_REGISTRY_UNAVAILABLE') return false
    throw error
  }
}

async function creatorPreset(ctx, cwd, selection) {
  const preset = await findManagementPreset(selection, 'standard', async (scope, signal) => {
    const dispatcher = visibleFibers(ctx, 'tool-skill', scope)[0]
    if (!dispatcher || dispatcher.effectiveConfig?.excludedSkills?.includes('skill-creator') || !canCreateFile(ctx, scope)) return false
    // Match the definition the slash dispatcher will load in the new session's cwd.
    const definition = await ctx.skills.get('skill-creator', { cwd, scope, signal })
    return definition?.invocation.userInvocable === true
  })
  if (preset) return preset
  throw problem('CREATOR_UNAVAILABLE', '当前工作区没有可用的技能创建模式。请在管理器中检查 /skill-creator 的调用方式和模式设置。')
}

function lacksMinimalInvocation(mode, dispatcher, tools, scope) {
  // Minimal may retain skill providers for reading while omitting the native
  // dispatcher. Confirm both entry points are absent in the effective scope.
  // Other compositions may have their own skill integration.
  if (mode.id !== 'minimal' || dispatcher || typeof tools?.get !== 'function') return false
  try { return !tools.get('skill', scope) }
  catch { return false } // The selected tool registry may be unloaded or ambiguous.
}

function within(root, path) {
  return Boolean(root && path && (resolve(root) === resolve(path) || relativeChild(root, path)))
}

function sourceCategory(skill, local, dir, cards) {
  if (USER_SOURCES.has(skill.source)) return 'user'
  if (local && (skill.source === 'bundled' || within(presetSkills, local.candidate.locator.path))) return 'builtin'
  const resources = skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path : null
  if (skill.source === 'bundled') {
    if (skill.provider === 'dsh-badge' && within(badgeAssets, resources)) return 'experimental'
    if (skill.provider === 'dsh-office' && within(officeAssets, resources)) return 'builtin'
    if (!skill.path && !skill.resourceBase && cards.has(skill)) return 'builtin'
  }
  return dir?.kind === 'custom' ? 'user' : 'provided'
}

function toggleReason(source, enabled, excluded, editable, effective) {
  if (excluded) return '当前模式限制了这项技能的调用。Agent 调用和用户斜杠调用均不可用。'
  if (source === 'builtin') {
    if (!effective) return '这项技能随 DSH 提供。所查模式优先使用另一项同名技能。'
    return enabled ? '这项技能随 DSH 提供，由当前预设启用 Agent 自动调用。' : '这项技能随 DSH 提供，当前配置已关闭 Agent 自动调用。'
  }
  if (editable) return null
  if (source === 'user') return '技能管理器对此技能文件只有读取权限。'
  return '这项技能的调用设置由提供它的插件或预设管理。'
}

function bundledCardCandidates(ctx, registry, entries) {
  const cards = new Set()
  for (const [module, provider, name] of cardRegistrations) {
    const registered = entries.get(name)
    if (!registered || registered.provider.name !== provider || registered.candidate.provider !== provider) continue
    const file = hostModulePath(module)
    const apply = file && localRequire(file).apply
    for (const runtime of ctx.registry.values()) {
      for (const fiber of runtime.fibers) {
        if (fiber.state !== ACTIVE || !(runtime.callback === apply || fiber.entry?.options?.name === module)) continue
        // The provider must win from the official plugin's own registry layer.
        // A session plugin may legitimately use the same provider/skill names.
        const scope = scopeOf(fiber.ctx)
        const layer = scope === undefined ? registry.layers?.global : registry.layers?.peek(scope)
        if (layer === registered.layer) cards.add(registered.candidate)
      }
    }
  }
  return cards
}

async function discoverSkills(ctx, registry, options) {
  // In DSH 0.2.3, snapshot() projects this same scoped collection to summaries
  // and deliberately removes candidate metadata. Reuse its discovery cache so
  // listing a package never loads each member's body via a provider's get().
  if (typeof registry.collect === 'function') {
    const result = await registry.collect(options)
    if (result?.entries instanceof Map && typeof result.cacheable === 'boolean') {
      return { skills: Array.from(result.entries.values(), entry => entry.candidate), complete: result.cacheable,
        cards: bundledCardCandidates(ctx, registry, result.entries) }
    }
  }
  return { ...await registry.snapshot(options), cards: new Set() }
}

// The registry returns the winning bare name. A package command can still
// resolve its own member when a personal skill wins that name in this scope.
async function pstackMembers(ctx, registry, options) {
  const { scope } = options
  const command = ctx.get('commands')?.find?.(scope, 'pstack')
  if (command?.definitionId !== 'dsh-pstack.pstack') return null
  for (const key of scopeChainOf(scope)) {
    const provider = registry.layers?.peek(key)?.providers.get('pstack')?.provider
    if (!provider) continue
    const found = observation(await provider.list(options))
    const members = found.candidates.filter(skill => skill.provider === 'pstack' &&
      skill.metadata?.package === '@kafukatree/dsh-pstack' && skill.metadata.pstackUserInvocable === true)
    return { members, provider, complete: found.complete }
  }
  return null
}

async function publishedSkillFile(skill) {
  if (typeof skill.path === 'string' && isAbsolute(skill.path)) {
    return { path: skill.path, info: await stat(skill.path).catch(() => null) }
  }
  const { resourceBase, locator } = skill
  // A locator is provider-owned and may be opaque. Accept it as a file only
  // when it names a conventional entry directly inside the declared directory.
  if (skill.path != null || resourceBase?.kind !== 'directory' || typeof resourceBase.path !== 'string' ||
      !isAbsolute(resourceBase.path) || typeof locator !== 'string' || !isAbsolute(locator)) return null
  const root = normalize(resourceBase.path)
  const path = normalize(locator)
  if (dirname(path) !== root || dirname(root) === root || !/^skill\.md$/i.test(basename(path))) return null
  try {
    if (await realpath(path) !== path) return null
    const info = await lstat(path)
    return info.isFile() ? { path, info } : null
  } catch (error) {
    if (missing(error) || ['EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return null
    throw error
  }
}

function declaredPackage(skill) {
  const name = skill.metadata?.package
  return typeof name === 'string' && name.length <= 214 && PACKAGE_NAME.test(name) ? name : null
}

// Package metadata is data, never a module to execute or a path supplied by a
// skill. Restrict reads to small, regular, non-linked files inside the root.
async function packageJson(path) {
  try {
    if (await realpath(path) !== path) return null
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || !info.size || info.size > 256 * 1024) return null
      const buffer = Buffer.alloc(info.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) return null
        offset += bytesRead
      }
      return JSON.parse(buffer.toString('utf8'))
    } finally { await file.close() }
  } catch { return null }
}

function installedRoot(path) {
  for (let root = path; dirname(root) !== root; root = dirname(root)) {
    const parent = dirname(root)
    if (basename(parent) === 'node_modules' || (basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules')) return root
  }
  return null
}

async function editableMarker(dir, family, cwd) {
  if (!dir || !(family?.markerId || family?.markerTemplate)) return null
  const root = family.root, marker = join(root, FAMILY_MARKER)
  try {
    const configuredRoot = await realpath(dir.path)
    if (!within(configuredRoot, root) || await realpath(root) !== root || !(await lstat(root)).isDirectory()) return null
    await access(root, constants.W_OK | constants.X_OK)
    if (family.markerId) {
      if (await realpath(marker) !== marker || !(await lstat(marker)).isFile()) return null
      await access(marker, constants.W_OK)
    } else {
      // Only a verified family can obtain its first marker. A configured
      // generic skill index, home or a workspace itself is never a package.
      if (root === configuredRoot && (dir.kind !== 'custom' || ['skills', '.dsh', '.agents'].includes(basename(root).toLowerCase())
          || root === homedir() || within(root, cwd))) return null
      if (await lstat(marker).catch(error => { if (!missing(error)) throw error })) return null
    }
    return { path: marker, root, lockRoot: dirname(root), lockName: family.markerId ?? family.markerTemplate.id }
  } catch { return null }
}

function memo(map, key, read) {
  if (!map.has(key)) map.set(key, read(key))
  return map.get(key)
}

const maxReferenceFileBytes = 64 * 1024
const inlineSiblingSkillPath = /(?:`(\.\.\/[a-z0-9][a-z0-9-]*\/SKILL\.md)`|\]\((\.\.\/[a-z0-9][a-z0-9-]*\/SKILL\.md)\))/g

async function documentedSiblingPaths(path, cache) {
  try {
    if (await realpath(path) !== path) return []
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat({ bigint: true })
      if (!info.isFile() || info.size > maxReferenceFileBytes) return []
      const version = `${info.dev}/${info.ino}/${info.size}/${info.mtimeNs}/${info.ctimeNs}`
      const previous = cache.get(path)
      if (previous?.version === version) return previous.paths
      const bytes = Buffer.alloc(Number(info.size))
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== bytes.length || (await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs) return []
      const text = bytes.toString('utf8')
      const opening = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)
      if (!opening) return []
      const body = text.slice(opening[0].length)
      const paths = [...new Set(Array.from(body.matchAll(inlineSiblingSkillPath), match => resolve(dirname(path), match[1] ?? match[2])))]
      cache.delete(path)
      cache.set(path, { version, paths })
      if (cache.size > 128) cache.delete(cache.keys().next().value)
      return paths
    } finally { await file.close() }
  } catch { return [] }
}

async function attachPackageReferences(group, cache, canonical) {
  // These are documentation references between known members. DSH's skill
  // tool does not traverse them or grant another invocation channel.
  const sources = []
  const targets = new Map()
  for (const { item } of group.entries) {
    if (item.excluded || !item.effective || !item.path || !relativeChild(group.root, item.path) || await canonical(item.path) !== item.path) continue
    if (item.invocation?.modelInvocable) sources.push(item)
    else targets.set(item.path, item)
  }
  if (!targets.size) return
  await Promise.all(sources.slice(0, 16).map(async source => {
    for (const path of await documentedSiblingPaths(source.path, cache)) {
      const target = targets.get(path)
      if (target) (target.referencedBy ??= []).push(source.name)
    }
  }))
  for (const item of targets.values()) item.referencedBy?.sort()
}

async function attachPackages(entries, cwd, referenceCache) {
  const manifests = new Map(), paths = new Map(), groups = new Map(), directoryMembers = new Map()
  const canonical = path => memo(paths, path, value => realpath(value).catch(() => null))
  for (const entry of entries) {
    if (!entry.dir) continue
    const members = directoryMembers.get(entry.dir.id) ?? []
    members.push(declaredPackage(entry.skill))
    directoryMembers.set(entry.dir.id, members)
  }
  await Promise.all(entries.map(async entry => {
    const { skill, item, dir, local } = entry
    const family = local?.candidate.family
    if (family) {
      const { root, name, label, description } = family
      const key = id('package', root, name)
      const group = groups.get(key) ?? { id: key, name, root, family, dir, label, description, entries: [], members: new Set(), declared: true }
      group.entries.push(entry)
      groups.set(key, group)
      return
    }
    const declared = declaredPackage(skill)
    // A home or project skills directory is an index of independent skills.
    // Do not look for a surrounding workspace package on an unmarked entry.
    if (local && !declared && USER_SOURCES.has(skill.source)) return
    const resources = skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path : null
    if (!resources || !isAbsolute(resources)) return
    const base = await canonical(resources)
      const member = item.path ? await canonical(item.path) : base
    if (!base || !within(base, member)) return
    const localRoot = dir ? await canonical(dir.path) : null
    if (dir && !within(localRoot, member)) return
    const collection = item.path && basename(member) !== 'SKILL.md' ? dirname(member) : dirname(base)
    const installed = installedRoot(member)
    const roots = installed ? [installed] : [collection]
    if (!installed && ['skills', 'assets'].includes(basename(collection))) roots.push(dirname(collection))

    let name, root, manifest
    for (const candidate of roots) {
      if (candidate === homedir() || dirname(candidate) === candidate || !relativeChild(candidate, member)) continue
      if (localRoot && !within(localRoot, candidate)) continue
      if (dir && dir.kind !== 'custom' && within(candidate, localRoot)) continue
      if (!installed && !local && !declared && !['skills', 'assets'].includes(basename(collection))) continue
      const data = await memo(manifests, candidate, path => packageJson(join(path, 'package.json')))
      if (!data) continue
      if (typeof data.name !== 'string' || !PACKAGE_NAME.test(data.name) || (declared && declared !== data.name)) return
      name = data.name; root = candidate; manifest = data
      break
    }
    // A dedicated custom root can declare a collection in each member's own
    // frontmatter, without an npm manifest. Never widen it to an ancestor.
    if (!root && declared && dir?.kind === 'custom' && collection === localRoot && !within(collection, cwd)
        && collection !== homedir() && directoryMembers.get(dir.id).every(name => name === declared)) {
      name = declared; root = collection
    }
    if (!root) return
    const key = id('package', root, name)
    const group = groups.get(key) ?? { id: key, name, root, manifest, entries: [], members: new Set(), declared: false }
    group.entries.push(entry)
    group.members.add(member)
    if (manifest && declared) group.declared = true
    groups.set(key, group)
  }))
  await Promise.all([...groups.values()].map(async group => {
    if (!group.declared && group.members.size < 2) return
    const { id, name, root, manifest } = group
    let meta
    if (manifest) {
      for (const language of ['zh-CN', 'zh', 'en']) {
        meta = (await packageJson(join(root, 'locale', `${language}.json`)))?.meta
        if (typeof meta?.title === 'string' && meta.title.trim()) break
      }
    }
    const label = [group.label, meta?.title, manifest?.displayName, name].find(value => typeof value === 'string' && value.trim())
    const description = [group.description, meta?.description, manifest?.description].find(value => typeof value === 'string' && value.trim()) ?? ''
    const canToggle = Boolean(await editableMarker(group.dir, group.family, cwd))
    const pkg = { id, name, label, description, root, enabled: group.family && (group.family.markerId || canToggle) ? group.family.enabled : null, canToggle }
    const categories = new Set(group.entries.map(({ item }) => item.category))
    const category = ['experimental', 'builtin', 'provided', 'user'].find(value => categories.has(value))
    for (const { item } of group.entries) { item.package = pkg; item.category = category }
    if (pkg.enabled !== false) await attachPackageReferences(group, referenceCache, canonical)
  }))
}

function removalSource(dir) {
  return dir?.kind === 'custom' || USER_SOURCES.has(dir?.source)
}

function providedRemovalRoots(ctx, reserved) {
  const roots = new Set(reserved)
  for (const fiber of activeFibers(ctx, filesystem.name)) {
    const config = fiber.effectiveConfig ?? {}
    for (const path of config.customSkillDirs ?? []) roots.add(resolve(path))
    const bundled = config.bundledSkillDir ?? (config.includeDefaultRoots !== false ? process.env.DSH_BUNDLED_SKILL_DIR : undefined)
    if (bundled) roots.add(resolve(bundled))
  }
  return roots
}

async function removalBoundary(directories, reserved, cwd, canonical) {
  const protectedRoots = await Promise.all([...directories.map(dir => dir.path), cwd, homedir()].map(canonical))
  const providerRoots = await Promise.all([...reserved].map(canonical))
  return path => !protectedRoots.some(root => within(path, root)) && !providerRoots.some(root => within(path, root) || within(root, path))
}

async function attachRemoval(entries, directories, reserved, cwd) {
  const groups = new Map(), canonicalPaths = new Map()
  const canonical = path => memo(canonicalPaths, path, value => canonicalizeWatchPath(value).catch(() => resolve(value)))
  const withinBoundary = await removalBoundary(directories, reserved, cwd, canonical)
  for (const entry of entries) {
    const pkg = entry.item.package
    if (pkg) {
      if (!groups.has(pkg.id)) groups.set(pkg.id, [])
      groups.get(pkg.id).push(entry)
    }
  }
  const occupants = new Map()
  await Promise.all(entries.map(async ({ item }) => {
    if (!item.path) return
    for (let path = await canonical(item.path); dirname(path) !== path; path = dirname(path)) {
      if (!occupants.has(path)) occupants.set(path, [])
      occupants.get(path).push(item)
    }
  }))
  function hostPath(local, path) {
    const fs = local?.ctx.get('fs')
    return !fs || fs.processPathFromHostPath?.(path) === path
  }
  async function annotate(item, target, genericReason) {
    let reason = genericReason
    if (target) {
      const actual = await canonical(target.path)
      const source = await canonical(target.dir.path)
      if (dirname(actual) !== source || !withinBoundary(actual) ||
          occupants.get(actual)?.some(row => target.kind === 'package' ? row.package?.id !== item.id : row.id !== item.id)) {
        reason = '此位置与共享目录、其他技能或提供方管理的来源重叠。'
      } else {
        try { await inspectRemoval(target); reason = null }
        catch (error) { reason = error.code === 'REMOVAL_NOT_ALLOWED' ? error.message : genericReason }
      }
    }
    item.canRemove = reason === null
    item.removeReason = reason
    return item.canRemove ? target : null
  }
  await Promise.all(entries.map(async entry => {
    const { item, dir, local } = entry
    let target
    if (!item.package && !local?.candidate.family && removalSource(dir) && local && item.category === 'user' && item.path && !declaredPackage(entry.skill)) {
      const relative = relativeChild(dir.path, local.candidate.locator.path)?.split(sep)
      const file = relative?.length === 1 && relative[0].endsWith('.md') && relative[0] !== 'SKILL.md'
      if (file || (relative?.length === 2 && relative[1] === 'SKILL.md')) {
        const path = join(dir.path, relative[0])
        if (hostPath(local, path) && await canonical(local.candidate.locator.path) === await canonical(item.path)) {
          target = { dir, id: item.id, kind: 'skill', name: item.name, scope: file ? 'file' : 'directory', path,
            entry: relative.join(sep), lockName: item.name }
        }
      }
    }
    entry.removal = await annotate(item, target, item.package || local?.candidate.family ? '这是工具包的一部分。请从所属工具包管理。' :
      '仅可移除当前用户拥有且路径可验证的独立技能。')
  }))
  const packageRemovals = new Map()
  await Promise.all([...groups.values()].map(async group => {
    const { item, dir, local } = group[0]
    const pkg = item.package, family = local?.candidate.family
    let target
    if (pkg && family?.markerId && removalSource(dir) && item.category === 'user' && hostPath(local, family.root) &&
        group.every(member => member.dir?.id === dir.id && member.local?.candidate.family?.root === family.root)) {
      target = { dir, id: pkg.id, kind: 'package', name: pkg.label, scope: 'directory', path: join(dir.path, basename(family.root)),
        lockName: family.markerId, members: group.map(({ item }) => ({ name: item.name, path: item.path })) }
      if (await canonical(target.path) !== family.root) target = null
    }
    const allowed = await annotate(pkg, target, '仅可移除由技能管理器确认导入归属的完整工具包。')
    if (allowed) packageRemovals.set(pkg.id, allowed)
  }))
  return packageRemovals
}

async function scan(ctx, mounts, config, cwd, scope, referenceCache, mode, { registry, tools, lookupOptions }) {
  mounts.reconcile()
  const fibers = visibleFibers(ctx, filesystem.name, scope)
  const scopedOptions = { ...lookupOptions, scope }
  const [snapshot, roots] = await Promise.all([
    discoverSkills(ctx, registry, scopedOptions), directoriesFor(lookupOptions.cwd, fibers, configured(config)),
  ])
  const { directories } = roots
  const dispatcher = visibleFibers(ctx, 'tool-skill', scope)[0]
  const excluded = new Set(dispatcher?.effectiveConfig?.excludedSkills ?? [])
  const invocationUnavailable = lacksMinimalInvocation(mode, dispatcher, tools, scope)
  const winners = new Map(snapshot.skills.map(skill => [skill.name, skillId(skill)]))
  const entries = new Map(snapshot.skills.map(skill => [skillId(skill), { skill }]))
  let complete = snapshot.complete
  const warnings = []
  const grouped = await pstackMembers(ctx, registry, scopedOptions)
  if (grouped) {
    if (!grouped.complete) complete = false
    for (const skill of grouped.members) {
      const key = skillId(skill)
      entries.set(key, { skill, groupedProvider: grouped.provider })
    }
  }
  const scannedScopes = new Set()
  const nested = new Set()
  function addLocal(ctx, config, found, mount) {
    if (!found.complete) complete = false
    for (const skill of found.candidates) {
      const key = skillId(skill)
      if (entries.get(key)?.local && !skill.family) continue
      const local = { ctx: mount?.familyContext(skill) ?? ctx, config, candidate: skill }
      const dir = directories.filter(dir => matchesDirectory(skill, dir)).sort((a, b) => b.path.length - a.path.length)[0]
      entries.set(key, { skill, local, dir })
      if (skill.family) nested.add(JSON.stringify([skill.source, skill.name, skill.path]))
    }
  }
  async function collectLocal(ctx, config) {
    const provider = reader(ctx, config)
    try { addLocal(ctx, config, observation(await provider.list(lookupOptions))) } finally { await provider.dispose() }
  }
  for (const fiber of fibers) {
    await collectLocal(fiber.ctx, fiber.effectiveConfig ?? {})
    const key = scopeOf(fiber.ctx)
    const mount = mounts.get(key)
    if (mount && !scannedScopes.has(key)) {
      scannedScopes.add(key)
      if (mount.provider) await collectLocal(mount.fiber.ctx, { providerName: CUSTOM_PROVIDER, includeDefaultRoots: false, customSkillDirs: mount.paths })
      const found = mount.families.get(lookupOptions.cwd) ?? await mount.familyList(lookupOptions)
      addLocal(mount.fiber.ctx, null, found, mount)
    }
  }
  for (const [key, { skill, local }] of entries) {
    if (local && !skill.family && winners.get(skill.name) !== key && nested.has(JSON.stringify([skill.source, skill.name, skill.path]))) entries.delete(key)
  }
  if (!complete) warnings.push('部分技能目录暂时无法完整读取，请刷新重试。')
  for (const dir of directories) {
    if (dir.kind === 'custom' && !dir.exists) warnings.push(`自定义目录暂时无法访问：${dir.path}`)
  }
  const items = await Promise.all([...entries].map(async ([key, entry]) => {
    const { skill, local, dir } = entry
    const { path, info } = await publishedSkillFile(skill) ?? { path: null, info: null }
    const editable = await editableFile(dir, local?.candidate.locator.path, path, local?.candidate.family)
    const effective = winners.get(skill.name) === key
    const excludedHere = excluded.has(skill.name)
    const enabled = skill.invocation?.modelInvocable === true && !excludedHere && !invocationUnavailable
    const source = sourceCategory(skill, local, dir, snapshot.cards)
    let reason = toggleReason(source, enabled, excludedHere, editable, effective)
    if (!excludedHere && local?.candidate.family?.enabled === false) reason = '所属工具包已停用。启用工具包后可使用成员原有的调用设置。'
    if (invocationUnavailable) reason = '当前模式未提供技能调用功能。仍可浏览技能说明。'
    entry.item = {
      id: key, name: skill.name, description: skill.description, whenToUse: skill.whenToUse ?? null,
      category: skill.metadata?.experimental === true ? 'experimental' : source, package: null,
      provider: skill.provider, source: skill.source, path,
      directoryPath: skill.resourceBase?.kind === 'directory' ? skill.resourceBase.path : path ? dirname(path) : null,
      sourceDirectoryPath: dir?.path ?? null,
      resourceBase: skill.resourceBase ?? null, directoryId: dir?.id ?? null, updatedAt: info?.mtimeMs ?? null,
      invocation: skill.invocation, enabled, canToggle: reason === null, toggleReason: reason,
      ...(entry.groupedProvider && !excludedHere && { manualCommand: `/pstack ${skill.name}` }),
      ...(invocationUnavailable ? { invocationAvailable: false } : {}),
      effective, excluded: excludedHere, shadowedBy: effective ? null : winners.get(skill.name) ?? null,
    }
    return entry.item
  }))
  await attachPackages([...entries.values()], cwd, referenceCache)
  const reserved = providedRemovalRoots(ctx, roots.reserved)
  const packageRemovals = await attachRemoval([...entries.values()], directories, reserved, cwd)
  items.sort((a, b) => a.name.localeCompare(b.name) || Number(b.effective) - Number(a.effective) || a.id.localeCompare(b.id))
  return { entries, packageRemovals, output: { items, directories, cwd, complete, warnings, mode } }
}

function flagValue(value) {
  if (value === undefined) return false
  const text = typeof value === 'string' ? value.toLowerCase() : value
  if (text === true || text === 1) return true
  if (text === false || text === 0) return false
  if (['true', 'yes', 'on', '1'].includes(text)) return true
  if (['false', 'no', 'off', '0'].includes(text)) return false
  throw new Error('技能调用字段已经改变，请检查 YAML 后刷新。')
}

// Replace only the value's YAML token. Preserve the body, comments, line
// endings, other frontmatter and any user-invocable setting byte-for-byte.
function withInvocation(raw, expectedName, enabled) {
  const opening = /^---\r?\n/.exec(raw)
  const closing = /^---\r?$/gm
  if (!opening) throw new Error('技能文件缺少 YAML 元信息。')
  closing.lastIndex = opening[0].length
  const end = closing.exec(raw)
  if (!end) throw new Error('技能文件的 YAML 元信息不完整。')
  const prefix = opening[0]
  const header = raw.slice(prefix.length, end.index)
  const doc = yaml.parseDocument(header)
  if (doc.errors.length || !yaml.isMap(doc.contents)) throw new Error('无法解析技能文件的 YAML 元信息。')
  const data = doc.toJS()
  if (data.name !== expectedName) throw new Error('技能名称已经改变，请刷新后再试。')
  if (flagValue(data[FLAG]) === !enabled) return raw
  const value = String(!enabled)
  const pair = doc.contents.items.find(pair => pair.key?.value === FLAG)
  let next
  if (pair) {
    const node = pair.value
    if (!(yaml.isScalar(node) || yaml.isAlias(node)) || !node.range) throw new Error('无法独立编辑技能的调用字段。')
    const [from, to] = node.range
    const token = header.slice(from, to)
    let updated = value
    if (node.type === 'QUOTE_DOUBLE') updated = `"${value}"`
    if (node.type === 'QUOTE_SINGLE') updated = `'${value}'`
    if (node.type === 'BLOCK_FOLDED' || node.type === 'BLOCK_LITERAL') {
      updated = token.replace(/(\n[ \t]*)(true|false|yes|no|on|off|1|0)(?=[ \t\r\n]*$)/i, `$1${value}`)
    }
    next = header.slice(0, from) + updated + header.slice(to)
  } else {
    const start = doc.contents.range[0]
    const indent = header.slice(header.lastIndexOf('\n', start - 1) + 1, start)
    if (doc.contents.flow) next = header.slice(0, start + 1) + `${FLAG}: ${value}, ` + header.slice(start + 1)
    else if (/^ *$/.test(indent)) next = header.slice(0, start) + `${FLAG}: ${value}` + prefix.slice(3) + indent + header.slice(start)
    else throw new Error('无法安全插入技能的调用字段。')
  }
  const checked = yaml.parse(next)
  const before = { ...data }
  const after = { ...checked }
  delete before[FLAG]
  delete after[FLAG]
  if (checked[FLAG] === undefined || flagValue(checked[FLAG]) !== !enabled || !isDeepStrictEqual(before, after)) {
    throw new Error('调用字段与其他 YAML 字段共用值，无法单独修改。')
  }
  return prefix + next + raw.slice(end.index)
}

async function updateSettingFile(locate, lockName, change) {
  const first = await locate()
  if (!first) throw new Error('技能文件已经移动或不可写，请刷新后再试。')
  await withSkillWriteLock(first.lockRoot ?? first.root, first.lockName ?? lockName, async () => {
    const target = await locate()
    if (!target || target.path !== first.path || target.root !== first.root) throw new Error('技能目录已经改变，请刷新后再试。')
    const file = await open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    let original, info
    try {
      info = await file.stat({ bigint: true })
      if (!info.isFile()) throw new Error('技能文件已经改变，请刷新后再试。')
      original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.readFile())
    } finally { await file.close() }
    const next = change(original)
    if (next === original) return
    const temp = join(dirname(target.path), `.dsh-skill-${randomUUID()}.tmp`)
    const mode = Number(info.mode & 0o7777n)
    const staged = await open(temp, 'wx', 0o600)
    try {
      try { await staged.writeFile(next); await staged.chmod(mode) } finally { await staged.close() }
      const [current, destination] = await Promise.all([lstat(target.path, { bigint: true }), locate()])
      if (destination?.path !== target.path || current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs) {
        throw new Error('技能文件在编辑期间发生改变，请刷新后再试。')
      }
      await rename(temp, target.path)
    } finally { await unlink(temp).catch(error => { if (!missing(error)) throw error }) }
  })
}

async function changeInvocation(entry, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('启用状态必须是布尔值。')
  if (!entry.item.canToggle) throw new Error(entry.item.toggleReason)
  const { dir, local, item } = entry
  const locate = () => editableFile(dir, local.candidate.locator.path, item.path, local.candidate.family)
  await updateSettingFile(locate, item.name, original => withInvocation(original, item.name, enabled))
}

// Publish a complete first marker without ever replacing an existing path.
// Recheck the directory identity and membership under the same import lock.
async function createPackageMarker(entry, cwd, refresh) {
  const { family } = entry.local.candidate
  const location = await editableMarker(entry.dir, family, cwd)
  if (!location) throw new Error('工具包根目录已改变或不可写，请刷新后再试。')
  await withSkillWriteLock(location.lockRoot, location.lockName, async () => {
    const info = await lstat(location.root, { bigint: true })
    const fresh = await refresh()
    const verified = fresh?.local?.candidate.family
    if (!verified || !isDeepStrictEqual(verified.markerTemplate, family.markerTemplate) || !await editableMarker(fresh.dir, verified, cwd)) {
      throw new Error('工具包的成员或目录已经改变，请刷新后再试。')
    }
    const text = `${JSON.stringify({ ...verified.markerTemplate, enabled: false }, null, 2)}\n`
    parseFamilyMarker(text)
    const temp = join(location.root, `.dsh-skill-${randomUUID()}.tmp`)
    const file = await open(temp, 'wx', 0o600)
    try {
      try { await file.writeFile(text) } finally { await file.close() }
      const current = await lstat(location.root, { bigint: true })
      if (info.dev !== current.dev || info.ino !== current.ino || await realpath(location.root) !== location.root) {
        throw new Error('工具包的目录已经改变，请刷新后再试。')
      }
      await link(temp, location.path)
    } finally { await unlink(temp).catch(error => { if (!missing(error)) throw error }) }
  })
}

function warnOverrides(items, output) {
  const winners = new Map(output.items.map(item => [item.id, item]))
  for (const item of items) {
    if (!item.shadowedBy) continue
    const winner = winners.get(item.shadowedBy)
    output.warnings.push(`技能 ${item.name} 已导入。技能目录优先使用同名技能 ${winner?.path || winner?.provider || ''}。`)
  }
}

export function createLibrary(ctx, config = ctx.fiber.effectiveConfig) {
  const mounts = mountDirectories(ctx, config)
  const referenceCache = new Map()
  async function withView(cwd, agent, action) {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('无法确定当前工作目录。')
    const physicalCwd = resolve(cwd)
    if (isManagementSelection(agent)) {
      // Keep the approved directory for file boundaries even when discovery has no project.
      const lookupOptions = agent.global === true ? {} : { cwd: physicalCwd }
      return withManagementScope(agent, management => action(physicalCwd, undefined, management.mode,
        { registry: ctx.skills, tools: ctx.get('tools'), management, lookupOptions }))
    }
    const presets = ctx.get('agentPresets')
    const cold = agent && coldPreset in agent
    const live = cold ? undefined : agent
    const mode = { id: null, source: agent ? 'session' : 'default' }
    let lease
    if (live?.ctx) mode.id = presets?.composedPreset?.(live.ctx) ?? null
    if (cold) mode.id = agent[coldPreset]
    if (!agent && presets?.resolve) {
      try {
        const preset = await presets.resolve()
        mode.id = preset.id
        if (typeof preset.name === 'string' && preset.name.trim()) mode.name = preset.name
      } catch (error) {
        if (!['agent-preset/no-default', 'agent-preset/not-found', 'agent-preset/invalid'].includes(error.code)) throw error
      }
    }
    if (mode.id && !mode.name && !['standard', 'cordis', 'minimal'].includes(mode.id) && presets?.readDocument) {
      try {
        const { name } = await presets.readDocument(mode.id)
        if (typeof name === 'string' && name.trim()) mode.name = name
      } catch (error) { if (error.code !== 'agent-preset/not-found') throw error }
    }
    if (!live && (mode.id !== null || (!agent && presets && !presets.resolve))) {
      if (!presets) throw problem('SESSION_MODE_UNAVAILABLE', '主机无法读取所选会话的模式。')
      try { lease = await presets.acquireScope(mode.id ?? undefined) }
      catch (error) {
        if (['agent-preset/not-found', 'agent-preset/invalid', 'agent-preset/no-default'].includes(error.code)) {
          throw problem('SESSION_MODE_UNAVAILABLE', '无法加载当前模式的技能目录，请刷新后重试。')
        }
        throw error
      }
    }
    try {
      const registry = (live?.ctx && presets?.serviceFor?.(live, 'skills')) || ctx.skills
      const tools = (live?.ctx && presets?.serviceFor?.(live, 'tools')) || ctx.get('tools')
      return await action(physicalCwd, live ?? lease?.key, mode, { registry, tools, lookupOptions: { cwd: physicalCwd } })
    }
    finally { await lease?.[Symbol.asyncDispose]() }
  }
  function filesystemFibers(scope, { management }) {
    if (!management) return visibleFibers(ctx, filesystem.name, scope)
    return [...new Set(management.scopes.flatMap(({ scope }) => visibleFibers(ctx, filesystem.name, scope)))]
  }
  function invalidate(scope, { management }) {
    if (!management) return mounts.invalidate(scope)
    for (const scoped of management.scopes) mounts.invalidate(scoped.scope)
  }
  async function view(cwd, scope, mode, services) {
    const { management } = services
    if (!management) return scan(ctx, mounts, config, cwd, scope, referenceCache, mode, services)
    const views = []
    for (const scoped of management.scopes) {
      management.signal?.throwIfAborted()
      views.push({ ...await scan(ctx, mounts, config, cwd, scoped.scope, referenceCache, scoped.mode, services), ...scoped })
    }
    management.signal?.throwIfAborted()
    const result = mergeManagementViews(views, management)
    if (views.length > 1) {
      // Validate the union for nested directories and definitions that only another mode exposes.
      result.packageRemovals = await attachRemoval([...result.entries.values()], result.output.directories,
        providedRemovalRoots(ctx, []), cwd)
    }
    return result
  }
  async function catalog(cwd, scope, mode, services) { return (await view(cwd, scope, mode, services)).output }
  async function removalTarget(cwd, scope, mode, services, kind, key, signal) {
    signal?.throwIfAborted()
    invalidate(scope, services)
    const current = await view(cwd, scope, mode, services)
    const entry = current.entries.get(key)
    const packageRow = kind === 'package' && current.output.items.find(item => item.package?.id === key)?.package
    const target = kind === 'package' ? current.packageRemovals.get(key) : entry?.removal
    if (!target) throw problem('REMOVAL_NOT_ALLOWED', (kind === 'package' ? packageRow : entry?.item)?.removeReason ?? '当前技能库中找不到可移除的目标。')
    return inspectRemoval(target, { deep: true, signal })
  }
  async function removalResult(cwd, scope, mode, services, receipt) {
    try {
      invalidate(scope, services)
      return { receipt, snapshot: await catalog(cwd, scope, mode, services) }
    } catch { return { receipt, snapshot: null, warning: '文件操作已完成，技能列表暂时无法更新。请刷新技能列表和恢复记录。' } }
  }
  async function recoverySources(cwd, scope, services) {
    const { directories, reserved } = await directoriesFor(services.lookupOptions.cwd, filesystemFibers(scope, services), configured(config))
    const withinBoundary = await removalBoundary(directories, providedRemovalRoots(ctx, reserved), cwd,
      path => canonicalizeWatchPath(path).catch(() => resolve(path)))
    return { directories: directories.filter(dir => removalSource(dir) && dir.exists && (dir.kind !== 'custom' || dir.writable)), withinBoundary }
  }
  function lookup(current, key) {
    const entry = current.entries.get(key)
    if (!entry) throw new Error('技能已移动或移除，请刷新列表。')
    return entry
  }
  async function saveDirectories(change) {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber.entry
    if (!editor || !entry) throw new Error('当前配置环境无法保存自定义目录。')
    await editor.edit(entry, current => {
      const dirs = current.customDirectories ?? []
      if (!Array.isArray(dirs)) throw new Error('自定义目录使用配置表达式，请先在插件设置中修改。')
      return { ...current, customDirectories: change(dirs) }
    })
    mounts.reconcile()
  }
  return {
    list(cwd, agent) { return withView(cwd, agent, catalog) },
    creatorPreset(cwd, selection) { return creatorPreset(ctx, cwd, selection) },
    refresh(cwd, agent) {
      return withView(cwd, agent, (cwd, scope, mode, services) => { invalidate(scope, services); return catalog(cwd, scope, mode, services) })
    },
    async modelCatalog(cwd, agent, { refresh = false, signal } = {}) {
      if (!agent || typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('无法确定会话技能的作用域。')
      signal?.throwIfAborted()
      if (refresh) mounts.invalidate(agent)
      const { skills, complete } = await ctx.skills.snapshot({ cwd, scope: agent, signal })
      const excluded = excludedSkills(ctx, agent)
      return { complete, skills: skills.filter(skill => skill.invocation?.modelInvocable === true && !excluded.has(skill.name))
        .map(({ name, description }) => ({ name, description })) }
    },
    targets(cwd, agent) {
      return withView(cwd, agent, async (_cwd, scope, _mode, services) => {
        const fibers = filesystemFibers(scope, services)
        return (await directoriesFor(services.lookupOptions.cwd, fibers, configured(config))).directories.filter(dir => dir.writable)
      })
    },
    detail(cwd, key, agent) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        const current = await view(cwd, scope, mode, services)
        const { item, local, groupedProvider, skill: candidate, origin = { item, scope } } = lookup(current, key)
        const { lookupOptions } = services
        const scopedOptions = { ...lookupOptions, scope: origin.scope }
        let skill
        if (origin.item.effective) skill = await services.registry.get(item.name, scopedOptions)
        else if (local?.candidate.family) skill = await getFamily(local.ctx, local.candidate, lookupOptions, filesystem)
        else if (local) {
          const provider = reader(local.ctx, local.config)
          try { skill = await provider.get(local.candidate, lookupOptions) } finally { await provider.dispose() }
        } else if (groupedProvider) skill = await groupedProvider.get(candidate, scopedOptions)
        if (!skill || skillId(skill) !== key) throw new Error('技能内容已经改变，请刷新列表。')
        return { ...item, mode, ...(services.management && { modes: current.output.modes }),
          content: skill.content, metadata: skill.metadata ?? {}, whenToUse: skill.whenToUse ?? null }
      })
    },
    prepareRemoval(cwd, kind, key, agent, signal) {
      return withView(cwd, agent, (cwd, scope, mode, services) => removalTarget(cwd, scope, mode, services, kind, key, signal))
    },
    commitRemoval(cwd, plan, agent, signal) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        const receipt = await removeSkill(plan, () => removalTarget(cwd, scope, mode, services, plan.kind, plan.id, signal).catch(error => {
          if (error.code === 'REMOVAL_NOT_ALLOWED') throw problem('TARGET_CHANGED', '原技能已改变，请刷新后重新确认。')
          throw error
        }), signal)
        return removalResult(cwd, scope, mode, services, receipt)
      })
    },
    listRemovals(cwd, agent, signal) {
      return withView(cwd, agent, async (cwd, scope, _mode, services) => listRemovedSkills(await recoverySources(cwd, scope, services), signal))
    },
    restoreRemoval(cwd, id, agent, signal) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        const receipt = await restoreSkill(() => recoverySources(cwd, scope, services), id, signal)
        return removalResult(cwd, scope, mode, services, receipt)
      })
    },
    setEnabled(cwd, key, enabled, agent) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        await changeInvocation(lookup(await view(cwd, scope, mode, services), key), enabled)
        invalidate(scope, services)
        return catalog(cwd, scope, mode, services)
      })
    },
    setPackageEnabled(cwd, key, enabled, agent) {
      if (typeof enabled !== 'boolean') throw new Error('启用状态必须是布尔值。')
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        const current = await view(cwd, scope, mode, services)
        const entry = [...current.entries.values()].find(entry => {
          const pkg = (entry.origin?.item ?? entry.item).package
          return pkg?.id === key && pkg.canToggle
        })
        if (!entry) throw new Error('找不到可更改启用状态的本地工具包。')
        const family = entry.local.candidate.family
        const members = current.output.items.filter(item => item.package?.id === key)
        if (!family.markerId) {
          if (enabled) return current.output
          await createPackageMarker(entry, cwd, async () => {
            invalidate(scope, services)
            return (await view(cwd, scope, mode, services)).entries.get(entry.item.id)
          })
          invalidate(scope, services)
          return catalog(cwd, scope, mode, services)
        }
        const locate = () => editableMarker(entry.dir, family, cwd)
        await updateSettingFile(locate, family.markerId, original => {
          const data = parseFamilyMarker(original)
          if (data.id !== family.markerId || data.members.length !== members.length || !data.members.every(member =>
            members.some(item => item.name === member.name && item.path === join(family.root, member.entry)))) {
            throw new Error('工具包信息已经改变，请刷新后再试。')
          }
          return data.enabled === enabled ? original : `${JSON.stringify({ ...data, enabled }, null, 2)}\n`
        })
        invalidate(scope, services)
        return catalog(cwd, scope, mode, services)
      })
    },
    addDirectory(cwd, input, label, agent) {
      if (label && typeof label === 'object' && agent === undefined) { agent = label; label = undefined }
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        if (typeof input !== 'string' || !input.trim() || !isAbsolute(expandHomePath(input.trim()))) throw new Error('请输入有效的绝对目录路径。')
        if (label !== undefined && typeof label !== 'string') throw new Error('目录名称必须是文本。')
        const path = await realpath(expandHomePath(input.trim())).catch(() => { throw new Error('目录不存在或无法访问。') })
        if (!(await stat(path)).isDirectory()) throw new Error('请选择文件夹。')
        await access(path, constants.R_OK | constants.X_OK)
        const { reserved, directories } = await directoriesFor(services.lookupOptions.cwd, filesystemFibers(scope, services), configured(config))
        const protectedRoots = [...reserved, ...directories.filter(dir => !dir.removable).map(dir => dir.path)]
        const canonical = await Promise.all(protectedRoots.map(path => canonicalizeWatchPath(path).catch(() => path)))
        if (canonical.includes(path)) throw new Error('DSH 已经在扫描此目录。')
        const row = { path, label: label?.trim() || basename(path) || path }
        await saveDirectories(dirs => dirs.some(dir => dir.path === path) ? dirs : [...dirs, row])
        return catalog(cwd, scope, mode, services)
      })
    },
    removeDirectory(cwd, key, agent) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        const { directories } = await directoriesFor(services.lookupOptions.cwd, filesystemFibers(scope, services), configured(config))
        const dir = directories.find(dir => dir.id === key)
        if (!dir) {
          if (typeof key === 'string' && key.startsWith('dir-custom-')) return catalog(cwd, scope, mode, services)
          throw new Error('找不到这个自定义目录。')
        }
        if (!dir.removable) throw new Error('仅可移除自定义目录。')
        await saveDirectories(dirs => dirs.filter(row => row.path !== dir.path))
        return catalog(cwd, scope, mode, services)
      })
    },
    imported(cwd, receipt, enabled, agent) {
      return withView(cwd, agent, async (cwd, scope, mode, services) => {
        if (!receipt || typeof receipt.path !== 'string' || !isAbsolute(receipt.path)) throw new Error('导入结果缺少有效的技能文件路径。')
        invalidate(scope, services)
        const current = await view(cwd, scope, mode, services)
        if (receipt.family) {
          if (!isAbsolute(receipt.familyRoot ?? '') || !Array.isArray(receipt.members) || !receipt.members.length) throw new Error('导入结果缺少工具包及成员的有效路径。')
          const root = await realpath(receipt.familyRoot)
          const key = id('package', root, receipt.family.id)
          const visible = current.output.items.filter(item => item.package?.id === key && item.directoryId === receipt.directoryId)
          const importedItems = await Promise.all(receipt.members.map(async member => {
            const path = typeof member.path === 'string' && isAbsolute(member.path) && await realpath(member.path)
            const matched = visible.find(item => item.path === path && item.name === member.name)
            if (!matched || !relativeChild(root, path)) throw new Error(`工具包已写入，但当前预设尚未发现成员 ${member.name}。请刷新后重试。`)
            return matched
          }))
          if (new Set(importedItems).size !== visible.length || importedItems.length !== visible.length) throw new Error('工具包的成员清单已经改变，请刷新后再试。')
          warnOverrides(importedItems, current.output)
          return { ...current.output, importedItems, importedItem: importedItems[0], importedPackage: importedItems[0].package }
        }
        const path = await realpath(receipt.path)
        const candidates = [...current.entries.values()].filter(({ item }) => item.name === receipt.name && item.directoryId === receipt.directoryId && item.path)
        let entry
        for (const candidate of candidates) {
          if (await realpath(candidate.item.path).catch(() => null) === path) { entry = candidate; break }
        }
        if (!entry) throw new Error(`技能已写入 ${receipt.path}，但当前预设尚未发现它。请检查目录后刷新。`)
        let output = current.output
        if (enabled !== undefined && enabled !== entry.item.invocation?.modelInvocable) {
          await changeInvocation(entry, enabled)
          invalidate(scope, services)
          output = await catalog(cwd, scope, mode, services)
        }
        const item = output.items.find(item => item.id === entry.item.id)
        if (!item) throw new Error('技能已写入，但文件在更新期间发生变化，请刷新后重试。')
        warnOverrides([item], output)
        return { ...output, importedItem: item }
      })
    },
  }
}
