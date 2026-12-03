import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { coldSkillView, Config, createLibrary, hostRequire, registerCreatorSkill } from '../library.mjs'
import { managementSelection } from '../management-view.mjs'
import { FAMILY_MARKER } from '../import-family.mjs'
import { createImports } from '../imports.mjs'
import { skillState } from '../skill-state.mjs'

const { Context } = hostRequire('@deepseek-ai/cordis')
const { SkillRegistry } = hostRequire('@deepseek-ai/dsh-skill')
const { bindScopeParent, createScope, scopeOf } = hostRequire('@deepseek-ai/dsh-scope')
const filesystem = hostRequire('@deepseek-ai/dsh-skill-filesystem')
const { updateVolatile } = hostRequire('@deepseek-ai/cosmokit')

function markdown(name, description, body = description) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

async function put(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}

// Real Cordis, scoped DSH registry, schema and filesystem plugin. Only the
// profile editor and the default-preset lease are isolated test substitutes.
async function fixture(t, options = {}) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-library-test-'))
  const dsh = join(temp, 'dsh'), agents = join(temp, 'agents'), bundle = join(temp, 'bundled')
  const project = join(temp, 'project'), cwd = join(project, 'deep', 'child')
  const custom = join(temp, 'team'), other = join(temp, 'other'), settings = join(temp, 'settings.json')
  await Promise.all([cwd, custom, other, bundle].map(path => mkdir(path, { recursive: true })))
  await Promise.all([put(join(project, '.git'), 'gitdir: test\n'), put(settings, JSON.stringify({ otherSetting: 23 }))])
  const root = new Context()
  const registered = await root.plugin(SkillRegistry)
  const preset = {}, agent = { id: 'session' }
  const scope = createScope(root, preset)
  bindScopeParent(agent, preset)
  const nativeConfig = { dshHome: dsh, agentsHome: agents, bundledSkillDir: bundle, watch: false, ...options }
  const native = await scope.ctx.plugin(filesystem, nativeConfig)
  const h = { root, scope, preset, agent, cwd, dsh, agents, project, custom, other, bundle, settings, temp, leases: 0, released: 0 }
  h.presets = {
    async acquireScope() { h.leases++; return { key: preset, [Symbol.asyncDispose]: async () => { h.released++ } } },
  }
  root.provide('agentPresets', h.presets)
  let tail = Promise.resolve()
  root.provide('configEditor', {
    async edit(entry, change) {
      const next = tail.then(async () => {
        if (h.failSave) throw new Error('fixture denied configuration write')
        assert.equal(entry, h.fiber.entry)
        const value = change(JSON.parse(await readFile(settings, 'utf8')))
        const checked = Config['~standard'].validate(value)
        assert.equal(checked.issues, undefined)
        await writeFile(settings, JSON.stringify(value))
        updateVolatile(h.fiber.effectiveConfig.customDirectories, checked.value.customDirectories)
        h.fiber.ctx.emit('loader/volatile-update', [['customDirectories']])
      })
      tail = next.catch(() => {})
      await next
    },
  })
  const managerPlugin = { name: 'manager-test', Config, inject: ['skills'], apply(ctx, config) {
    ctx.fiber.entry = { options: { id: 'fixture' } }
    h.library = createLibrary(ctx, config)
  } }
  h.start = async () => { h.fiber = await root.plugin(managerPlugin, JSON.parse(await readFile(settings, 'utf8'))) }
  await h.start()
  // All deletions are confined to this exact mkdtemp path after plugin teardown.
  t.after(async () => {
    await h.fiber.dispose()
    await native.dispose()
    await scope.dispose()
    await registered.dispose()
    await rm(temp, { recursive: true, force: true })
  })
  h.snapshot = () => root.skills.snapshot({ cwd, scope: agent, signal: new AbortController().signal })
  return h
}

test('creator prefers the selected writable mode, respects exclusions and uses the winning definition’s slash policy', async t => {
  const h = await fixture(t)
  const modes = new Map([['standard', h.scope]])
  for (const id of ['cordis', 'review', 'blocked', 'minimal', 'program', 'read-program']) modes.set(id, createScope(h.root, {}))
  const keys = new Map([...modes].map(([id, scope]) => [id, scopeOf(scope.ctx)]))
  h.presets.list = async () => [...modes.keys()].map(id => ({ id }))
  const acquired = []
  h.presets.acquireScope = async id => {
    acquired.push(id)
    return { key: keys.get(id), [Symbol.asyncDispose]: async () => {} }
  }
  h.root.provide('agents', {})
  h.root.provide('workingDirectory', {})
  h.root.provide('tools', { register() {}, get(name, key) {
    if (key === keys.get('program') || key === keys.get('read-program')) return name === 'run_code' ? { name } : undefined
    return name === 'write' && key !== keys.get('review') ? { name } : undefined
  } })
  const fsContribution = { name: 'tool-fs', Config: hostRequire('@deepseek-ai/dsh-tool-fs').Config, apply() {} }
  await modes.get('program').ctx.plugin(fsContribution, { write: false, applyPatch: true })
  await modes.get('read-program').ctx.plugin(fsContribution, { write: false, edit: false })
  for (const [id, scope] of modes) {
    if (id !== 'minimal') await scope.ctx.plugin(hostRequire('@deepseek-ai/dsh-tool-skill'), {
      excludedSkills: id === 'blocked' ? ['skill-creator'] : [],
    })
  }
  const provider = await h.root.plugin({ name: 'manager-creator-test', inject: ['skills'], apply: registerCreatorSkill })
  t.after(async () => {
    await provider.dispose()
    for (const [id, scope] of modes) if (id !== 'standard') await scope.dispose()
  })
  const select = async id => h.library.creatorPreset(h.cwd, await managementSelection(h.presets, id))
  assert.equal(await select('cordis'), 'cordis')
  assert.deepEqual(acquired, ['cordis'])
  assert.equal(await select('program'), 'program')
  for (const id of [null, 'review', 'blocked', 'minimal', 'read-program']) assert.equal(await select(id), 'standard')

  // The project's same-name skill owns the slash policy. A disabled command
  // must not fall through to a lower-precedence bundled definition.
  await h.root.plugin(filesystem, { dshHome: h.dsh, agentsHome: h.agents, watch: false })
  const local = await put(join(h.project, '.dsh/skills/skill-creator.md'), markdown('skill-creator', 'User-owned namesake'))
  await h.library.refresh(h.cwd, await managementSelection(h.presets, null))
  assert.equal(await select('cordis'), 'cordis')
  await put(local, markdown('skill-creator', 'User-owned namesake').replace('\n---\n', '\nuser-invocable: false\n---\n'))
  await h.library.refresh(h.cwd, await managementSelection(h.presets, null))
  await assert.rejects(select('standard'), { code: 'CREATOR_UNAVAILABLE' })
  assert.equal(await h.library.creatorPreset(h.other, await managementSelection(h.presets, 'standard')), 'standard')
  const global = await managementSelection(h.presets, null, undefined, { global: true })
  await assert.rejects(h.library.creatorPreset(h.cwd, global), { code: 'CREATOR_UNAVAILABLE' })
  assert.equal(await h.library.creatorPreset(h.other, global), 'standard')
})

test('default, live and cold views follow their own preset policies and release stale leases', async t => {
  const h = await fixture(t)
  const creator = {}
  const scope = createScope(h.root, creator)
  t.after(async () => { await scope.dispose() })
  h.root.provide('agents', {}); h.root.provide('tools', { register() {} }); h.root.provide('workingDirectory', {})
  await scope.ctx.plugin(filesystem, { dshHome: h.dsh, agentsHome: h.agents, bundledSkillDir: h.bundle, watch: false })
  await scope.ctx.plugin(hostRequire('@deepseek-ai/dsh-tool-skill'), { excludedSkills: ['limited'] })
  await put(join(h.dsh, 'skills/limited.md'), markdown('limited', 'limited'))
  await put(join(h.dsh, 'skills/editable.md'), markdown('editable', 'editable'))
  const keys = new Map([['standard', h.preset], ['cordis', creator]])
  let defaultId = 'standard'
  const data = []
  h.presets.resolve = async () => ({ id: defaultId })
  h.presets.composedPreset = ctx => ctx === scope.ctx ? 'cordis' : undefined
  h.presets.acquireScope = async id => {
    const key = keys.get(id)
    if (!key) throw Object.assign(new Error('stale preset'), { code: 'agent-preset/not-found' })
    data.push(['acquire', id, key])
    return { key, [Symbol.asyncDispose]: async () => { data.push(['release', id, key]) } }
  }
  const ordinary = await h.library.list(h.cwd)
  assert.deepEqual(ordinary.mode, { id: 'standard', source: 'default' })
  const limited = ordinary.items.find(row => row.name === 'limited')
  assert.equal(limited.enabled, true)
  assert.equal(limited.excluded, false)
  const cold = coldSkillView('cordis')
  const projected = await h.library.refresh(h.cwd, cold)
  assert.deepEqual(projected.mode, { id: 'cordis', source: 'session' })
  const detail = await h.library.detail(h.cwd, limited.id, cold)
  assert.deepEqual(detail.mode, projected.mode)
  assert.equal(detail.excluded, true)
  assert.equal(detail.enabled, false)
  assert.deepEqual(detail.invocation, limited.invocation)
  assert.match(detail.toggleReason, /当前模式限制/)
  const edited = await h.library.setEnabled(h.cwd, ordinary.items.find(row => row.name === 'editable').id, false, cold)
  assert.deepEqual(edited.mode, projected.mode)
  assert.equal(edited.items.find(row => row.name === 'editable').enabled, false)

  const live = { id: 'live-creator', ctx: scope.ctx }
  bindScopeParent(live, creator)
  const liveView = await h.library.list(h.cwd, live)
  assert.deepEqual(liveView.mode, projected.mode)
  assert.equal(liveView.items.find(row => row.id === limited.id).excluded, true)
  assert.deepEqual((await h.library.list(h.cwd, coldSkillView(null))).mode, { id: null, source: 'session' })
  defaultId = 'cordis'
  assert.deepEqual((await h.library.list(h.cwd)).mode, { id: 'cordis', source: 'default' })
  await assert.rejects(h.library.detail(h.cwd, 'missing', cold), /刷新列表/)
  keys.delete('cordis')
  await assert.rejects(h.library.list(h.cwd, cold), { code: 'SESSION_MODE_UNAVAILABLE' })
  assert.deepEqual(data.map(([action]) => action), Array.from({ length: 6 }, () => ['acquire', 'release']).flat())
})

test('Minimal reports missing skill invocation only when the scoped native tool and dispatcher are absent', async t => {
  const h = await fixture(t)
  const minimal = {}, other = {}
  const scope = createScope(h.root, minimal)
  const otherScope = createScope(h.root, other)
  t.after(async () => { await scope.dispose(); await otherScope.dispose() })
  const { ToolsService, defineTool } = hostRequire('@deepseek-ai/dsh-tools')
  h.root.provide('systemPrompt', { tools() {} })
  h.root.provide('agents', {}); h.root.provide('workingDirectory', {})
  await h.root.plugin(ToolsService)
  await h.root.plugin(hostRequire('@deepseek-ai/dsh-tool-registry-native'))
  h.root.skills.register({ name: 'readable', description: 'Visible provider', content: 'body', source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true } })
  h.presets.resolve = async id => ({ id: id ?? 'minimal' })
  h.presets.readDocument = async () => ({ name: 'My mode' })
  h.presets.acquireScope = async id => ({ key: id === 'minimal' ? minimal : other, async [Symbol.asyncDispose]() {} })
  const read = async view => (await h.library.list(h.cwd, view)).items.find(row => row.name === 'readable')

  assert.equal(h.root.tools.get('skill', minimal), undefined)
  const row = await read(coldSkillView('minimal'))
  assert.equal(row.invocationAvailable, false)
  assert.equal(row.enabled, false)
  assert.deepEqual(row.invocation, { modelInvocable: true, userInvocable: true })
  assert.match(row.toggleReason, /当前模式未提供技能调用功能/)
  assert.equal((await h.library.detail(h.cwd, row.id, coldSkillView('minimal'))).content, 'body')

  const custom = await h.library.list(h.cwd, coldSkillView('custom'))
  assert.deepEqual(custom.mode, { id: 'custom', source: 'session', name: 'My mode' })
  assert.equal(custom.items[0].invocationAvailable, undefined)

  const nativeSkill = hostRequire('@deepseek-ai/dsh-tool-skill')
  const installedElsewhere = await otherScope.ctx.plugin(nativeSkill, {})
  assert.ok(h.root.tools.get('skill', other))
  assert.equal(h.root.tools.get('skill', minimal), undefined)
  assert.equal((await read(coldSkillView('minimal'))).invocationAvailable, false)
  await installedElsewhere.dispose()

  const registration = await scope.ctx.plugin({ inject: ['tools'], apply(ctx) {
    ctx.tools.register(defineTool({ name: 'skill', description: 'Custom skill handler', parameters: {},
      output: { schema: { type: 'string' } }, async execute() { return '' } }))
  } })
  assert.ok(h.root.tools.get('skill', minimal))
  assert.equal((await read(coldSkillView('minimal'))).invocationAvailable, undefined)
  await registration.dispose()

  const override = await scope.ctx.plugin(nativeSkill, {})
  assert.equal((await read(coldSkillView('minimal'))).enabled, true)
  await override.dispose()
  assert.equal((await read(coldSkillView('minimal'))).invocationAvailable, false)
})

test('default, preset, project, runtime and managed roots follow the scoped registry and keep same-name files distinct', async t => {
  const h = await fixture(t)
  const same = 'common-skill'
  const files = [
    [join(h.project, '.dsh/skills/project/SKILL.md'), 'project-dsh'],
    [join(h.project, '.agents/skills/agent.md'), 'project-agents'],
    [join(h.custom, 'ANY-NAME/SKILL.md'), 'custom'],
    [join(h.dsh, 'skills/personal.md'), 'user-dsh'],
    [join(h.agents, 'skills/sharing/SKILL.md'), 'user-agents'],
    [join(h.bundle, 'official/SKILL.md'), 'bundled'],
  ]
  await Promise.all(files.map(([path, description]) => put(path, markdown(same, description))))
  await put(join(h.dsh, 'skills/.system/SKILL.md'), markdown('hidden-special', 'system directory'))
  await put(join(h.custom, 'standalone.md'), markdown('team-only', 'custom only'))
  h.root.skills.register({ name: 'virtual-skill', description: 'plugin supplied', source: 'runtime', content: 'virtual text' })
  const initial = await h.library.list(h.cwd)
  assert.equal(h.leases, h.released)
  assert.equal(initial.directories.filter(x => ['project', 'shared'].includes(x.kind)).length, 3)
  assert.equal(initial.directories.find(x => x.source === 'project-dsh').path, join(h.project, '.dsh/skills'))
  assert.equal(initial.items.some(x => x.name === 'hidden-special' || x.name === 'team-only'), false)
  assert.equal((await h.snapshot()).complete, true) // AbortSignal must work even with zero extra roots.
  const inventory = await h.library.addDirectory(h.cwd, h.custom, '团队技能', h.agent)
  const choices = inventory.items.filter(x => x.name === same)
  assert.equal(new Set(choices.map(x => x.id)).size, 6)
  assert.equal(choices.filter(x => x.effective).length, 1)
  const winner = choices.find(x => x.effective)
  assert.equal(winner.source, 'project-dsh')
  assert.equal(winner.sourceDirectoryPath, join(h.project, '.dsh/skills'))
  for (const item of choices) {
    const detail = await h.library.detail(h.cwd, item.id, h.agent)
    assert.equal(detail.content, item.source)
    assert.equal(detail.category, item.source === 'bundled' ? 'builtin' : 'user')
    assert.equal(detail.category, item.category)
    assert.equal(detail.package, null)
    if (!item.effective) assert.equal(item.shadowedBy, winner.id)
    if (item.source === 'bundled') assert.equal(item.canToggle, false)
  }
  const virtual = inventory.items.find(x => x.name === 'virtual-skill')
  assert.equal(virtual.canToggle, false)
  assert.equal(virtual.category, 'provided')
  assert.equal(virtual.path, null)
  assert.equal((await h.library.detail(h.cwd, virtual.id, h.agent)).content, 'virtual text')
  assert.equal((await h.root.skills.get('team-only', { cwd: h.cwd, scope: h.agent })).content, 'custom only')
  assert.equal(await h.root.skills.get('team-only', { cwd: h.cwd }), undefined)
  const plainScope = {}
  assert.deepEqual(await h.library.targets(h.cwd, plainScope), [])
  assert.equal((await h.library.list(h.cwd, plainScope)).items.some(x => x.name === 'team-only'), false)
  await Promise.all(files.slice(0, 2).map(([target]) => unlink(target)))
  await h.library.refresh(h.cwd, h.agent)
  assert.equal((await h.root.skills.get(same, { cwd: h.cwd, scope: h.agent })).description, 'custom')
  await h.library.removeDirectory(h.cwd, inventory.directories.find(x => x.kind === 'custom').id, h.agent)
  assert.equal((await h.root.skills.get(same, { cwd: h.cwd, scope: h.agent })).description, 'user-dsh')
  assert.equal(await readFile(files[2][0], 'utf8'), markdown(same, 'custom'))
})

test('global management discovers and edits cross-project skills without including project definitions', async t => {
  const h = await fixture(t)
  h.presets.list = async () => [{ id: 'standard' }]
  const workspace = await managementSelection(h.presets, 'standard')
  const global = await managementSelection(h.presets, null, undefined, { global: true })
  const name = 'same-name'
  const personalPath = await put(join(h.dsh, 'skills/same.md'), markdown(name, 'Personal skill', 'Global body'))
  const projectText = markdown(name, 'Project skill', 'Project body')
  const projectPath = await put(join(h.project, '.dsh/skills/same.md'), projectText)
  await put(join(h.agents, 'skills/shared.md'), markdown('shared', 'Shared skill'))
  await put(join(h.bundle, 'provided.md'), markdown('provided', 'Bundled skill'))
  await put(join(h.custom, 'custom.md'), markdown('custom-source', 'Custom skill'))
  for (const [base, prefix] of [[join(h.project, '.agents/skills'), 'project'], [join(h.dsh, 'skills'), 'personal']]) {
    for (const member of ['first', 'second']) {
      const skill = `${prefix}-${member}`
      await put(join(base, `${prefix}-package/skills/${member}/SKILL.md`), markdown(skill, `${skill} member`, `${skill} body`))
    }
  }
  const runtime = { name: 'scoped-runtime', source: 'runtime', description: 'Scoped registration', content: 'Runtime body' }
  await h.scope.ctx.plugin({ name: 'global-discovery-test', inject: ['skills'], apply(ctx) {
    ctx.skills.register(runtime)
    ctx.skills.registerProvider(() => ({
      name: 'cwd-sensitive',
      async list({ cwd }) {
        return [{ name: 'registered-provider', description: cwd ? 'Project provider' : 'Global provider',
          source: 'provided', provider: 'cwd-sensitive', invocation: { modelInvocable: true, userInvocable: true }, rank: 100, locator: { cwd } }]
      },
      async get({ locator, rank, ...summary }, { cwd }) {
        assert.equal(locator.cwd, cwd)
        return { ...summary, content: cwd ? 'Project provider body' : 'Global provider body' }
      },
    }))
  } })
  await h.library.addDirectory(h.cwd, h.custom, global)

  const named = await h.library.refresh(h.cwd, workspace)
  const project = named.items.find(item => item.path === projectPath)
  assert.equal(project.effective, true)
  assert.equal(named.items.find(item => item.path === personalPath).shadowedBy, project.id)
  assert.ok(named.items.find(item => item.name === 'project-first')?.package)
  assert.equal((await h.library.detail(h.cwd, project.id, workspace)).content, 'Project body')
  assert.equal((await h.snapshot()).skills.find(item => item.name === name).source, 'project-dsh')

  const crossProject = await h.library.list(h.cwd, global)
  assert.equal(crossProject.cwd, h.cwd)
  assert.deepEqual(crossProject.directories.map(dir => dir.source).sort(), ['custom', 'user-agents', 'user-dsh'])
  assert.deepEqual((await h.library.targets(h.cwd, global)).map(dir => dir.source).sort(), ['custom', 'user-dsh'])
  assert.deepEqual(crossProject.items.map(item => item.name).sort(),
    ['custom-source', 'personal-first', 'personal-second', 'provided', 'registered-provider', 'same-name', 'scoped-runtime', 'shared'])
  const personal = crossProject.items.find(item => item.path === personalPath)
  assert.equal(personal.effective, true)
  assert.equal(personal.enabled, true)
  assert.equal(personal.modeStates[0].shadowedBy, null)
  assert.equal((await h.library.detail(h.cwd, personal.id, global)).content, 'Global body')
  assert.equal((await h.library.detail(h.cwd, crossProject.items.find(item => item.name === runtime.name).id, global)).content, 'Runtime body')
  assert.equal((await h.library.detail(h.cwd, crossProject.items.find(item => item.name === 'registered-provider').id, global)).content, 'Global provider body')
  const familyMember = crossProject.items.find(item => item.name === 'personal-first')
  assert.ok(familyMember.package)
  assert.equal((await h.library.detail(h.cwd, familyMember.id, global)).content, 'personal-first body')
  await assert.rejects(h.library.detail(h.cwd, project.id, global), /刷新列表/)
  await assert.rejects(h.library.setEnabled(h.cwd, project.id, false, global), /刷新列表/)
  const imported = await h.library.imported(h.cwd, { path: personalPath, name, directoryId: personal.directoryId }, false, global)
  assert.equal(imported.importedItem.shadowedBy, null)
  assert.equal(imported.importedItem.enabled, false)
  assert.doesNotMatch(imported.warnings.join('\n'), /同名技能/)
  assert.equal((await h.library.detail(h.cwd, personal.id, global)).invocation.modelInvocable, false)
  assert.equal(await readFile(projectPath, 'utf8'), projectText)

  const projectPlan = await h.library.prepareRemoval(h.cwd, 'skill', project.id, workspace)
  const removedProject = await h.library.commitRemoval(h.cwd, projectPlan, workspace)
  const personalPlan = await h.library.prepareRemoval(h.cwd, 'skill', personal.id, global)
  const removedPersonal = await h.library.commitRemoval(h.cwd, personalPlan, global)
  assert.deepEqual(await h.library.listRemovals(h.cwd, global), [removedPersonal.receipt])
  await assert.rejects(h.library.restoreRemoval(h.cwd, removedProject.receipt.id, global), { code: 'REMOVAL_NOT_FOUND' })
  assert.equal((await h.library.restoreRemoval(h.cwd, removedPersonal.receipt.id, global)).snapshot.items.find(item => item.id === personal.id).enabled, false)
  assert.ok((await h.library.restoreRemoval(h.cwd, removedProject.receipt.id, workspace)).snapshot.items.some(item => item.id === project.id))
  const protectedSkill = await put(join(h.dsh, 'skills/active-directory/SKILL.md'), markdown('active-directory', 'Active directory'))
  const approvedCwd = join(dirname(protectedSkill), 'child')
  await mkdir(approvedCwd)
  const active = (await h.library.refresh(approvedCwd, global)).items.find(item => item.path === protectedSkill)
  assert.equal(active.canRemove, false)
  await assert.rejects(h.library.prepareRemoval(approvedCwd, 'skill', active.id, global), { code: 'REMOVAL_NOT_ALLOWED' })
})

test('custom configuration survives remount, concurrent edits, retries, save rejection and preset replacement', async t => {
  const h = await fixture(t)
  let targets = await h.library.targets(h.cwd)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].exists, false)
  assert.equal(targets[0].writable, true)
  await assert.rejects(stat(join(h.dsh, 'skills')), { code: 'ENOENT' })
  await put(join(h.custom, 'skill.md'), markdown('survivor', 'loaded'))
  await Promise.all([h.library.addDirectory(h.cwd, h.custom, h.agent), h.library.addDirectory(h.cwd, h.other, 'other', h.agent)])
  const alias = join(h.temp, 'alias')
  await symlink(h.custom, alias, 'dir')
  await h.library.addDirectory(h.cwd, alias, h.agent)
  targets = await h.library.targets(h.cwd)
  assert.equal(targets.filter(x => x.kind === 'custom').length, 2)
  assert.equal(JSON.parse(await readFile(h.settings, 'utf8')).otherSetting, 23)
  await h.fiber.dispose()
  assert.equal(await h.root.skills.get('survivor', { cwd: h.cwd, scope: h.agent }), undefined)
  await h.start()
  assert.equal((await h.root.skills.get('survivor', { cwd: h.cwd, scope: h.agent })).description, 'loaded')
  const newer = {}, next = createScope(h.root, newer)
  try {
    await next.ctx.plugin(filesystem, { dshHome: h.dsh, agentsHome: h.agents, bundledSkillDir: h.bundle, watch: false })
    assert.equal((await h.root.skills.get('survivor', { cwd: h.cwd, scope: newer })).description, 'loaded')
  } finally { await next.dispose() }
  assert.equal(await h.root.skills.get('survivor', { cwd: h.cwd, scope: newer }), undefined)
  const dir = (await h.library.targets(h.cwd)).find(x => x.path === h.custom)
  h.failSave = true
  await assert.rejects(h.library.removeDirectory(h.cwd, dir.id), /denied configuration write/)
  assert.equal((await h.root.skills.get('survivor', { cwd: h.cwd, scope: h.agent })).description, 'loaded')
  h.failSave = false
  await h.library.removeDirectory(h.cwd, dir.id)
  await h.library.removeDirectory(h.cwd, dir.id)
  assert.equal(await readFile(join(h.custom, 'skill.md'), 'utf8'), markdown('survivor', 'loaded'))
  await assert.rejects(h.library.removeDirectory(h.cwd, targets[0].id), /仅可移除/)
  await assert.rejects(h.library.addDirectory(h.cwd, join(h.temp, 'missing')), /不存在/)
})

test('model flag edits preserve instructions, YAML/comments, CRLF, Unix mode and user invocation', async t => {
  const h = await fixture(t)
  const original = '---\r\n# 中文\r\nname: toggle-me\r\ndescription: >-\r\n  multiple lines\r\n  of detail\r\nuser-invocable: false\r\nmetadata: {v: 3}\r\n---\r\n\r\nA literal line.\r\n---\r\nBody text.\r\n'
  const target = await put(join(h.dsh, 'skills/toggle-me/SKILL.md'), original)
  await chmod(target, 0o664)
  const key = (await h.library.list(h.cwd)).items.find(x => x.name === 'toggle-me').id
  const disabled = await h.library.setEnabled(h.cwd, key, false, h.agent)
  assert.equal(disabled.items.find(x => x.id === key).enabled, false)
  assert.deepEqual((await h.snapshot()).skills[0].invocation, { modelInvocable: false, userInvocable: false })
  const saved = await readFile(target, 'utf8')
  assert.equal(saved.replace('disable-model-invocation: true\r\n', ''), original)
  assert.equal((await stat(target)).mode & 0o777, 0o664)
  const first = (await stat(target)).ino
  await h.library.setEnabled(h.cwd, key, false)
  assert.equal((await stat(target)).ino, first)
  await Promise.all([h.library.setEnabled(h.cwd, key, true), h.library.setEnabled(h.cwd, key, true)])
  assert.deepEqual((await h.root.skills.get('toggle-me', { cwd: h.cwd, scope: h.agent })).invocation, { modelInvocable: true, userInvocable: false })
  assert.equal((await h.library.detail(h.cwd, key)).metadata.v, 3)
  assert.deepEqual(await readdir(join(h.dsh, 'skills')), ['toggle-me'])
  const samples = [
    ['disable-model-invocation: "YES" # keep', 'disable-model-invocation: "false" # keep'],
    ['disable-model-invocation: on # keep', 'disable-model-invocation: false # keep'],
    ["disable-model-invocation: '1' # keep", "disable-model-invocation: 'false' # keep"],
    ['disable-model-invocation: |-\n  true', 'disable-model-invocation: |-\n  false'],
  ]
  for (const [before, after] of samples) {
    const input = `---\nname: toggle-me\ndescription: test\n${before}\n---\noriginal\n`
    await writeFile(target, input)
    await h.library.refresh(h.cwd)
    await h.library.setEnabled(h.cwd, key, true)
    assert.equal(await readFile(target, 'utf8'), input.replace(before, after))
  }
  const flow = '---\n{name: toggle-me, description: test} # keep map\n---\nbody\n'
  await writeFile(target, flow)
  await h.library.refresh(h.cwd)
  await h.library.setEnabled(h.cwd, key, false)
  assert.equal(await readFile(target, 'utf8'), flow.replace('{name:', '{disable-model-invocation: true, name:'))
})

test('external symlinks and runtime policy stay read-only, and model discovery exposes only eligible summaries', async t => {
  const h = await fixture(t)
  const original = markdown('from-link', 'readable via link')
  const external = await put(join(h.temp, 'outside', 'folder', 'SKILL.md'), original)
  const personal = join(h.dsh, 'skills')
  await mkdir(personal, { recursive: true })
  await symlink(dirname(external), join(personal, 'shortcut'), 'dir')
  await put(join(personal, 'blocked.md'), markdown('excluded', 'private detail'))
  await put(join(personal, 'disabled.md'), '---\nname: disabled\ndescription: disabled test\ndisable-model-invocation: true\n---\nbody')
  // Mount the shipped tool-skill policy with inert tool/agent dependencies.
  const tool = hostRequire('@deepseek-ai/dsh-tool-skill')
  h.root.provide('agents', {})
  h.root.provide('tools', { register() {} })
  h.root.provide('workingDirectory', {})
  const policy = await h.scope.ctx.plugin(tool, { excludedSkills: ['excluded'] })
  try {
    const rows = (await h.library.list(h.cwd, h.agent)).items
    for (const name of ['excluded', 'from-link']) {
      const row = rows.find(x => x.name === name)
      assert.equal(row.canToggle, false)
      assert.equal(row.category, 'user')
      assert.equal(row.excluded, name === 'excluded')
      assert.match(row.toggleReason, name === 'excluded' ? /当前模式限制/ : /读取权限/)
      await assert.rejects(h.library.setEnabled(h.cwd, row.id, false, h.agent), error => error.message === row.toggleReason)
    }
    assert.equal(skillState(rows.find(x => x.name === 'excluded')).key, 'excluded')
    assert.equal(skillState(rows.find(x => x.name === 'disabled')).key, 'manual')
    assert.equal(await readFile(external, 'utf8'), original)
    assert.deepEqual(await h.library.modelCatalog(h.cwd, h.agent, { refresh: true, signal: new AbortController().signal }),
      { complete: true, skills: [{ name: 'from-link', description: 'readable via link' }] })
    await assert.rejects(h.library.modelCatalog(h.cwd, h.agent, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  } finally { await policy.dispose() }
})

test('import registration identifies the exact shadowed definition, reports its winner and can be retried', async t => {
  const h = await fixture(t)
  await put(join(h.project, '.dsh/skills/project.md'), markdown('shared-name', 'project'))
  const source = await put(join(h.temp, 'incoming.md'), markdown('shared-name', 'incoming'))
  const initial = await h.library.addDirectory(h.cwd, h.custom)
  const target = initial.directories.find(d => d.kind === 'custom')
  const imports = createImports({ home: h.temp })
  t.after(() => imports.dispose())
  const draft = await imports.preview({ type: 'local', path: source })
  const receipt = await imports.commit({ token: draft.token, directory: target })
  const { path } = receipt
  const changed = await h.library.imported(h.cwd, receipt, false)
  assert.equal(changed.importedItem.enabled, false)
  assert.equal(changed.importedItem, changed.items.find(x => x.path === path))
  assert.equal(changed.items.find(x => x.effective).enabled, true)
  assert.match(changed.warnings.join('\n'), /同名技能/)
  await h.library.imported(h.cwd, receipt, false)
  const next = await imports.preview({ type: 'local', path: source })
  await assert.rejects(imports.commit({ token: next.token, directory: target }), { code: 'CONFLICT' })
  await h.library.setEnabled(h.cwd, changed.importedItem.id, true)
  await assert.rejects(imports.commit({ token: next.token, directory: target, conflict: 'replace' }), { code: 'CONFLICT' })
  const replaced = await imports.commit({ token: next.token, directory: target, conflict: 'replace' })
  assert.equal(replaced.replaced, true)
  assert.equal((await h.library.imported(h.cwd, replaced, true)).importedItem.enabled, true)
  await assert.rejects(h.library.imported(h.cwd, { ...receipt, directoryId: 'no-such-directory' }, false), /尚未发现/)
  assert.equal(await readFile(join(h.project, '.dsh/skills/project.md'), 'utf8'), markdown('shared-name', 'project'))
})

test('custom-only native presets refresh their own candidates and never acquire managed import targets', async t => {
  const h = await fixture(t, { includeDefaultRoots: false })
  const file = await put(join(h.bundle, 'readme.md'), markdown('bundled-fixture', 'first version'))
  const initial = await h.library.list(h.cwd, h.agent)
  assert.deepEqual(initial.directories, [])
  assert.equal(initial.items[0].description, 'first version')
  await h.library.addDirectory(h.cwd, h.custom)
  await put(join(h.custom, 'extra.md'), markdown('hidden-extra', 'owner added elsewhere'))
  await writeFile(file, markdown('bundled-fixture', 'second version'))
  const model = await h.library.modelCatalog(h.cwd, h.agent, { refresh: true })
  assert.deepEqual(model.skills, [{ name: 'bundled-fixture', description: 'second version' }])
  assert.deepEqual(await h.library.targets(h.cwd, h.agent), [])
})

test('an unavailable custom directory remains removable, can recover and emits an incomplete warning on a failing root', async t => {
  const h = await fixture(t)
  const file = await put(join(h.custom, 'maybe.md'), markdown('available-again', 'ok'))
  const initial = await h.library.addDirectory(h.cwd, h.custom)
  const alias = join(h.temp, 'parked')
  await rename(h.custom, alias)
  await symlink(h.custom, h.custom)
  const failed = await h.library.refresh(h.cwd)
  assert.equal(failed.complete, false)
  assert.ok(failed.warnings.length > 0)
  assert.ok(failed.directories.some(row => row.removable && !row.writable))
  assert.equal((await h.library.targets(h.cwd)).some(row => row.path === h.custom), false)
  await unlink(h.custom)
  await rename(alias, h.custom)
  const recovered = await h.library.refresh(h.cwd)
  assert.equal(recovered.complete, true)
  assert.equal(recovered.items.find(row => row.path === file).id, initial.items.find(row => row.path === file).id)
})

test('installed preset documentation, Office, the official badge bundle and ordinary plugins have distinct origins', async t => {
  const from = createRequire(process.resourcesPath ? join(process.resourcesPath, 'app.asar/dsh/package.json') : join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const presetRoot = join(dirname(from.resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
  const h = await fixture(t, { customSkillDirs: [presetRoot] })
  const office = await h.scope.ctx.plugin(hostRequire('@deepseek-ai/dsh-skill-office'), {})
  const badge = await h.scope.ctx.plugin(hostRequire('@deepseek-ai/dsh-skill-badge'))
  t.after(async () => { await badge.dispose(); await office.dispose() })
  h.root.skills.register({ name: 'experimental-name', description: 'ordinary third-party', content: 'body', provider: 'pstack', source: 'bundled', metadata: { experimental: 'true' } })
  h.root.skills.register({ name: 'trial', description: 'explicitly experimental', content: 'body', source: 'runtime', metadata: { experimental: true } })
  let rows = (await h.library.list(h.cwd)).items
  const expected = { 'dsh-doc': 'builtin', office: 'builtin', 'dsh-badge': 'experimental', 'experimental-name': 'provided', trial: 'experimental' }
  for (const [name, category] of Object.entries(expected)) {
    const row = rows.find(row => row.name === name)
    assert.equal(row.category, category, name)
    assert.equal(row.canToggle, false)
    assert.equal(row.package, null)
    assert.equal((await h.library.detail(h.cwd, row.id)).category, category)
  }
  const officeItem = rows.find(row => row.name === 'office')
  const officeRoot = join(dirname(from.resolve('@deepseek-ai/dsh-skill-office/package.json')), 'assets', 'office')
  const officeEntry = join(officeRoot, 'SKILL.md')
  const { candidate: publishedOffice } = (await h.root.skills.collect({ cwd: h.cwd, scope: h.agent })).entries.get('office')
  assert.equal(publishedOffice.path, undefined)
  assert.equal(publishedOffice.locator, officeEntry)
  assert.equal(officeItem.path, officeEntry)
  assert.equal(officeItem.updatedAt, (await stat(officeEntry)).mtimeMs)
  assert.match((await h.library.detail(h.cwd, officeItem.id)).content, /## Python environment/)
  const doc = rows.find(row => row.name === 'dsh-doc')
  assert.deepEqual([doc.provider, doc.source, doc.effective, doc.enabled], ['filesystem', 'custom', true, true])
  assert.match(doc.toggleReason, /当前预设启用/)
  await assert.rejects(h.library.setEnabled(h.cwd, doc.id, false), error => error.message === doc.toggleReason)
  await put(join(h.project, '.dsh/skills/my-doc.md'), markdown('dsh-doc', 'project override'))
  rows = (await h.library.refresh(h.cwd)).items
  assert.equal(rows.find(row => row.name === 'dsh-doc' && row.effective).category, 'user')
  assert.match(rows.find(row => row.id === doc.id).toggleReason, /同名/)
  h.root.provide('agents', {}); h.root.provide('tools', { register() {} }); h.root.provide('workingDirectory', {})
  const policy = await h.scope.ctx.plugin(hostRequire('@deepseek-ai/dsh-tool-skill'), { excludedSkills: ['dsh-doc'] })
  try { assert.match((await h.library.detail(h.cwd, doc.id)).toggleReason, /当前模式限制/) } finally { await policy.dispose() }
})

test('pathless candidates need a real entry locator inside their declared resource directory', async t => {
  const h = await fixture(t)
  const root = join(h.temp, 'provider-assets')
  const entry = await put(join(root, 'SKILL.md'), 'entry')
  const outside = await put(join(h.other, 'SKILL.md'), 'outside')
  const linkDir = join(h.temp, 'linked-asset')
  await symlink(root, linkDir, 'dir')
  const fake = [
    ['opaque', root, 'SKILL.md'],
    ['out-of-root', root, outside],
    ['unavailable', join(h.temp, 'missing'), join(h.temp, 'missing', 'SKILL.md')],
    ['linked-entry', linkDir, join(linkDir, 'SKILL.md')],
    ['valid-entry', root, entry],
    ['virtual-entry', null, entry],
  ]
  const withdraw = h.root.skills.registerProvider(() => ({
    name: 'resources',
    async list() {
      return fake.map(([name, directory, locator]) => ({ name, description: name, provider: 'resources', source: 'runtime', rank: 500,
        locator, resourceBase: directory ? { kind: 'directory', path: directory } : { kind: 'virtual', description: 'virtual' },
        invocation: { modelInvocable: true, userInvocable: true } }))
    },
    async get(candidate) { return { ...candidate, content: 'provider Overview' } },
  }))
  t.after(withdraw)
  const { items } = await h.library.list(h.cwd)
  for (const [name] of fake) {
    const item = items.find(row => row.name === name)
    assert.equal(item.path, name === 'valid-entry' ? entry : null, name)
    assert.equal((await h.library.detail(h.cwd, item.id)).content, 'provider Overview')
  }
})

test('package identity uses a real manifest, member root and localized title without loading member bodies', async t => {
  const h = await fixture(t)
  const root = join(h.temp, 'node_modules/@vendor/kit'), other = join(h.temp, 'second/node_modules/@vendor/kit')
  const declared = { package: '@vendor/kit' }
  const candidates = [], calls = []
  for (const [directory, names] of [[root, ['write-doc', 'read-doc']], [other, ['other-copy']]]) {
    await put(join(directory, 'package.json'), JSON.stringify({ name: '@vendor/kit', description: 'package description' }))
    await put(join(directory, 'locale/zh.json'), JSON.stringify({ meta: { title: 'Toolkit', description: '本地化说明' } }))
    for (const name of names) {
      const body = name === 'write-doc' ? 'Open `../read-doc/SKILL.md` for further steps. Also see `../other-copy/SKILL.md` and /unproven.' : name
      const path = await put(join(directory, 'skills', name, 'SKILL.md'), markdown(name, name, body))
      candidates.push({ provider: 'third-party', source: 'bundled', name, description: name, rank: 600, locator: name, path,
        resourceBase: { kind: 'directory', path: dirname(path) }, invocation: { modelInvocable: name === 'write-doc', userInvocable: true }, metadata: declared })
    }
  }
  const withdraw = h.root.skills.registerProvider(() => ({ name: 'third-party', async list() { return candidates },
    async get(candidate) { calls.push(candidate.name); return { ...candidate, content: 'exact detail' } } }))
  t.after(withdraw)
  await put(join(h.dsh, 'skills/local.md'), '---\nname: testing-lab\ndescription: ordinary file\nmetadata: {experimental: "true", package: "@vendor/kit"}\n---\nbody\n')
  await put(join(h.dsh, 'skills/preview.md'), '---\nname: early-access\ndescription: declared preview\nmetadata: {experimental: true}\n---\nbody\n')
  const rows = (await h.library.list(h.cwd)).items
  assert.deepEqual(calls, [])
  const first = rows.find(row => row.name === 'write-doc'), second = rows.find(row => row.name === 'read-doc')
  const separate = rows.find(row => row.name === 'other-copy')
  assert.equal(first.category, 'provided')
  assert.equal(first.package.name, '@vendor/kit')
  assert.equal(first.package.label, 'Toolkit')
  assert.equal(first.package.description, '本地化说明')
  assert.equal(first.package.root, root)
  assert.equal(first.package.canToggle, false)
  assert.equal(second.package.id, first.package.id)
  assert.notEqual(separate.package.id, first.package.id)
  assert.deepEqual(second.referencedBy, ['write-doc'])
  assert.equal(separate.referencedBy, undefined)
  assert.equal(skillState(second).key, 'manual')
  assert.equal(rows.find(row => row.name === 'testing-lab').package, null)
  assert.equal(rows.find(row => row.name === 'testing-lab').category, 'user')
  assert.equal(rows.find(row => row.name === 'early-access').category, 'experimental')
  assert.deepEqual((await h.library.detail(h.cwd, first.id)).package, first.package)
  assert.deepEqual(calls, ['write-doc'])
  await put(first.path, markdown(first.name, first.name, 'Open /read-doc.'))
  const updated = (await h.library.refresh(h.cwd)).items.find(row => row.id === second.id)
  assert.equal(updated.referencedBy, undefined)
})

test('an imported family retains its shared switch, same-name winner and independent member flags after remount', async t => {
  const h = await fixture(t)
  const target = (await h.library.list(h.cwd)).directories.find(row => row.kind === 'personal')
  const root = join(target.path, 'writing-kit')
  const names = ['shared-member', 'quiet-member'], members = []
  for (const name of names) {
    const entry = `skills/${name}/SKILL.md`
    const text = markdown(name, `from ${name}`).replace('---\n\n', `${name === 'quiet-member' ? 'disable-model-invocation: true\n' : ''}---\n\n`)
    members.push({ name, entry, path: await put(join(root, entry), text) })
  }
  const readme = await put(join(root, 'README.md'), '# Writing Kit\n')
  const marker = { version: 1, id: 'writing-kit', name: 'Writing Kit', description: 'A family', entry: 'README.md', enabled: true,
    members: members.map(({ name, entry }) => ({ name, entry })), source: { format: 'archive', label: 'writing.zip' } }
  await put(join(root, FAMILY_MARKER), JSON.stringify(marker))
  await put(join(h.project, '.dsh/skills/project.md'), markdown('shared-member', 'project override'))
  const receipt = { name: 'Writing Kit', path: readme, familyRoot: root, directoryId: target.id, family: marker, members }
  let result = await h.library.imported(h.cwd, receipt)
  assert.equal(result.importedPackage.root, root)
  assert.equal(result.importedPackage.label, 'Writing Kit')
  assert.equal(result.importedPackage.canToggle, true)
  assert.equal(result.importedItems.length, 2)
  assert.ok(result.importedItems.every(row => row.category === 'user' && row.directoryId === target.id))
  const [first, quiet] = result.importedItems
  assert.equal(first.effective, false)
  assert.equal(first.enabled, true)
  assert.equal(skillState(first).key, 'shadowed')
  assert.equal((await h.library.detail(h.cwd, first.id)).content, 'from shared-member')
  assert.equal(quiet.enabled, false)
  assert.equal(skillState(quiet).key, 'manual')
  assert.match(result.warnings.join('\n'), /同名/)
  await assert.rejects(h.library.imported(h.cwd, { ...receipt, members: members.slice(0, 1) }), /清单/)
  await assert.rejects(h.library.imported(h.cwd, { ...receipt, directoryId: 'wrong' }), /尚未发现/)
  const originals = await Promise.all(members.map(member => readFile(member.path, 'utf8')))
  const switched = await h.library.setPackageEnabled(h.cwd, first.package.id, false)
  assert.ok(switched.items.filter(row => row.package).every(row => !row.enabled && !row.invocation.userInvocable))
  assert.ok(switched.items.filter(row => row.package).every(row => skillState(row).key === 'off'))
  assert.deepEqual(await Promise.all(members.map(member => readFile(member.path, 'utf8'))), originals)
  assert.equal((await h.root.skills.get('quiet-member', { cwd: h.cwd, scope: h.agent })).invocation.userInvocable, false)
  await h.fiber.dispose(); await h.start()
  result = await h.library.imported(h.cwd, receipt)
  assert.equal(result.importedPackage.id, first.package.id)
  assert.equal(result.importedPackage.enabled, false)
  await h.library.setPackageEnabled(h.cwd, first.package.id, true)
  await h.library.setEnabled(h.cwd, quiet.id, true)
  assert.equal((await h.root.skills.get('quiet-member', { cwd: h.cwd, scope: h.agent })).invocation.modelInvocable, true)
  assert.equal((await h.root.skills.get('shared-member', { cwd: h.cwd, scope: h.agent })).description, 'project override')
})

test('a second filesystem provider in the same preset discovers its own independent package and releases it on disposal', async t => {
  const h = await fixture(t)
  const extra = join(h.temp, 'additional'), root = join(extra, 'compose')
  await put(join(root, 'skills/outline/SKILL.md'), markdown('outline', 'outline'))
  await put(join(root, 'skills/finalize/SKILL.md'), markdown('finalize', 'finalize'))
  await h.library.list(h.cwd)
  const more = await h.scope.ctx.plugin(filesystem, { includeDefaultRoots: false, customSkillDirs: [extra], providerName: 'additional-skills', watch: false })
  try {
    const members = (await h.library.list(h.cwd)).items.filter(item => item.package?.root === root)
    assert.equal(members.length, 2)
    assert.ok(members.every(item => item.category === 'provided' && !item.canToggle))
    assert.equal((await h.root.skills.get('outline', { scope: h.agent, cwd: h.cwd })).content, 'outline')
  } finally { await more.dispose() }
  assert.equal((await h.library.refresh(h.cwd)).items.some(item => item.package?.root === root), false)
})

test('first disabling a verified unpacked family preserves its identity, readme and member invocation across remount', async t => {
  const h = await fixture(t)
  const directory = join(h.dsh, 'skills'), root = join(directory, '铺写'), marker = join(root, FAMILY_MARKER)
  const first = await put(join(root, 'skills/check/SKILL.md'), markdown('check', 'Check files'))
  const second = await put(join(root, 'skills/quiet/SKILL.md'), markdown('quiet', 'Quiet').replace('---\n\n', 'disable-model-invocation: true\n---\n\n'))
  await put(join(root, 'package.json'), JSON.stringify({ name: '@example/checks' }))
  const readme = await put(join(root, 'README.md'), '# 本地检查\n\n检查源文件。\n')
  const before = await Promise.all([first, second, readme].map(path => readFile(path)))
  let view = await h.library.refresh(h.cwd)
  const pkg = view.items.find(row => row.name === 'check').package
  assert.equal(pkg.name, '@example/checks')
  assert.equal(pkg.canRemove, false)
  assert.deepEqual([pkg.enabled, pkg.canToggle], [true, true])
  await h.library.setPackageEnabled(h.cwd, pkg.id, true)
  await assert.rejects(stat(marker), { code: 'ENOENT' })
  view = await h.library.setPackageEnabled(h.cwd, pkg.id, false)
  assert.deepEqual(view.items.map(row => [row.package.id, row.enabled]), [[pkg.id, false], [pkg.id, false]])
  assert.equal(JSON.parse(await readFile(marker)).enabled, false)
  assert.equal(view.items[0].package.canRemove, false)
  await assert.rejects(stat(join(directory, FAMILY_MARKER)), { code: 'ENOENT' })
  await h.fiber.dispose(); await h.start()
  assert.equal((await h.library.list(h.cwd)).items[0].package.name, '@example/checks')
  assert.equal((await h.root.skills.get('check', { cwd: h.cwd, scope: h.agent })).invocation.modelInvocable, false)
  view = await h.library.setPackageEnabled(h.cwd, pkg.id, true)
  assert.deepEqual(view.items.map(row => [row.name, row.enabled]), [['check', true], ['quiet', false]])
  assert.deepEqual(await Promise.all([first, second, readme].map(path => readFile(path))), before)
})

test('only standalone owned entries can be removed and recovered after manager remount', async t => {
  const h = await fixture(t)
  const root = join(h.dsh, 'skills')
  const flat = await put(join(root, 'notes.md'), markdown('notes', 'Flat personal skill'))
  const safe = await put(join(root, 'chapter/SKILL.md'), markdown('chapter', 'Local directory skill'))
  const asset = await put(join(root, 'chapter/docs/example.txt'), 'ordinary attachment')
  const project = await put(join(h.project, '.dsh/skills/project.md'), markdown('project', 'Project skill'))
  const shared = await put(join(h.agents, 'skills/shared.md'), markdown('shared', 'Shared source skill'))
  const unsafe = await put(join(root, 'workspace/SKILL.md'), markdown('workspace', 'Surrounding workspace'))
  const nested = await put(join(root, 'workspace/registered/keep.md'), markdown('keep', 'Another registered directory'))
  const foreign = await put(join(h.bundle, 'native.md'), markdown('native', 'Shipped provider skill'))
  const link = join(root, 'linked.md')
  await symlink(await put(join(h.other, 'linked.md'), markdown('linked', 'External skill')), link)
  await h.library.addDirectory(h.cwd, dirname(nested))
  const initial = await h.library.refresh(h.cwd)
  const item = name => initial.items.find(entry => entry.name === name)
  for (const name of ['notes', 'chapter', 'project', 'shared', 'keep']) assert.equal(item(name)?.canRemove, true, name)
  for (const name of ['workspace', 'native', 'linked']) assert.equal(item(name)?.canRemove, false, name)
  await assert.rejects(h.library.prepareRemoval(h.cwd, 'skill', item('workspace').id), { code: 'REMOVAL_NOT_ALLOWED' })
  const plan = await h.library.prepareRemoval(h.cwd, 'skill', item('chapter').id)
  assert.equal(plan.path, dirname(safe))
  assert.equal(plan.scope, 'directory')
  await writeFile(asset, 'edited attachment')
  await assert.rejects(h.library.commitRemoval(h.cwd, plan), { code: 'TARGET_CHANGED' })
  assert.equal(await readFile(asset, 'utf8'), 'edited attachment')

  const fresh = await h.library.prepareRemoval(h.cwd, 'skill', item('chapter').id)
  const results = await Promise.allSettled([h.library.commitRemoval(h.cwd, fresh), h.library.commitRemoval(h.cwd, fresh)])
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  const { receipt, snapshot } = results.find(result => result.status === 'fulfilled').value
  assert.equal(snapshot.items.some(row => row.id === item('chapter').id), false)
  await assert.rejects(stat(safe), { code: 'ENOENT' })
  await h.fiber.dispose(); await h.start()
  assert.deepEqual(await h.library.listRemovals(h.cwd), [receipt])

  await mkdir(dirname(safe))
  assert.equal((await h.library.listRemovals(h.cwd))[0].canRestore, false)
  await assert.rejects(h.library.restoreRemoval(h.cwd, receipt.id), { code: 'TARGET_OCCUPIED' })
  assert.deepEqual(await readdir(dirname(safe)), [])
  const { directories } = await h.library.addDirectory(h.cwd, dirname(safe))
  const registered = directories.find(dir => dir.path === dirname(safe))
  await rmdir(dirname(safe))
  assert.match((await h.library.listRemovals(h.cwd))[0].restoreReason, /来源重叠/)
  await assert.rejects(h.library.restoreRemoval(h.cwd, receipt.id), { code: 'REMOVAL_NOT_ALLOWED' })
  await h.library.removeDirectory(h.cwd, registered.id)
  assert.equal((await h.library.listRemovals(h.cwd))[0].canRestore, true)
  const restored = await h.library.restoreRemoval(h.cwd, receipt.id)
  assert.equal(restored.snapshot.items.some(row => row.id === item('chapter').id), true)
  assert.equal(restored.receipt.canRestore, false)
  assert.deepEqual(await h.library.listRemovals(h.cwd), [])
  assert.equal(await readFile(asset, 'utf8'), 'edited attachment')
  for (const path of [flat, project, shared, foreign, unsafe, nested, link]) assert.ok(await stat(path))
})

test('flat removal rejects substituted files and a linked recycle area, and restores without disturbing siblings', async t => {
  const h = await fixture(t)
  const root = join(h.dsh, 'skills')
  const instruction = markdown('skill', 'Flat fixture')
  const file = await put(join(root, 'skill.md'), instruction)
  const sibling = await put(join(root, 'notes.txt'), 'unrelated sibling')
  const recycle = join(root, '.dsh-skill-removals')
  const id = (await h.library.refresh(h.cwd)).items.find(row => row.name === 'skill').id
  const prepare = () => h.library.prepareRemoval(h.cwd, 'skill', id)
  const original = await prepare()
  assert.equal(original.scope, 'file')
  const moved = join(h.other, 'original.md')
  await rename(file, moved)
  await writeFile(file, instruction)
  await assert.rejects(h.library.commitRemoval(h.cwd, original), { code: 'TARGET_CHANGED' })
  assert.equal(await readFile(file, 'utf8'), instruction)
  await symlink(h.other, recycle)
  await assert.rejects(h.library.commitRemoval(h.cwd, await prepare()), { code: 'REMOVAL_NOT_ALLOWED' })
  assert.deepEqual(await readdir(h.other), ['original.md'])
  await unlink(recycle)

  const { receipt } = await h.library.commitRemoval(h.cwd, await prepare())
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await writeFile(file, 'new same-path file')
  await assert.rejects(h.library.restoreRemoval(h.cwd, receipt.id), { code: 'TARGET_OCCUPIED' })
  assert.equal(await readFile(file, 'utf8'), 'new same-path file')
  await unlink(file)
  await h.library.restoreRemoval(h.cwd, receipt.id)
  assert.equal(await readFile(file, 'utf8'), instruction)
  assert.equal(await readFile(sibling, 'utf8'), 'unrelated sibling')
  assert.equal(await readFile(moved, 'utf8'), instruction)
})

test('installed action-card registrations are builtin only in their own scope layer', async t => {
  const h = await fixture(t)
  for (const [name, service] of Object.entries({ pluginManager: { async listBundles() { return [] } }, tools: { guard() {} },
    agents: { list() { return [] } }, subagents: {}, profileContext: { dir: h.temp },
    actionCards: { register() {}, skillProvider(candidate, get) { return () => ({ name: candidate.provider, async list() { return [candidate] }, get }) } } })) {
    h.root.provide(name, service)
  }
  const creation = await h.root.plugin(hostRequire('@deepseek-ai/dsh-creation-recommendations'))
  const plugins = await h.root.plugin(hostRequire('@deepseek-ai/dsh-plugin-recommendations'))
  try {
    const rows = (await h.library.refresh(h.cwd)).items
    for (const name of ['personalized-pages', 'official-plugins']) {
      const row = rows.find(item => item.name === name)
      assert.equal(row?.category, 'builtin', name)
      assert.equal(row.enabled, true)
      assert.equal(row.canToggle, false)
      assert.equal(row.package, null)
    }
    const substitute = await h.scope.ctx.plugin({ name: 'another-card-plugin', inject: ['skills'], apply(ctx) {
      ctx.skills.registerProvider(() => ({ name: 'dsh-personalized-pages', async list() { return [{ name: 'personalized-pages',
        description: 'external preset', provider: 'dsh-personalized-pages', invocation: { modelInvocable: true, userInvocable: false },
        source: 'bundled', rank: 600, locator: null }] }, async get() {} }))
    } })
    try { assert.equal((await h.library.list(h.cwd)).items.find(row => row.name === 'personalized-pages').category, 'provided') } finally { await substitute.dispose() }
  } finally { await plugins.dispose(); await creation.dispose() }
})
