import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import * as host from '../host.mjs'
import { limits } from '../import-files.mjs'
import { createImports } from '../imports.mjs'
import { hostRequire } from '../library.mjs'

const owner = id => ({ id, principal: { kind: 'owner' }, signal: new AbortController().signal })
const encoded = (path, content) => ({ path, base64: Buffer.from(content).toString('base64') })
const markdown = '---\nname: sample\ndescription: Test input\n---\n\nA skill for this test.\n'

async function setup(t) {
  const temp = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-skill-manager-test-'))
  const workspace = { id: 'workspace', path: path.join(temp, 'project') }
  const other = { id: 'another', path: path.join(temp, 'other') }
  const target = { id: 'custom', path: path.join(temp, 'skills'), kind: 'custom', writable: true }
  const personal = { id: 'personal-dir', path: path.join(temp, 'personal', 'skills'), kind: 'personal', writable: true }
  await Promise.all([workspace.path, other.path, target.path].map(dir => mkdir(dir)))
  const opened = []
  const ctx = {
    agents: { get: () => assert.fail('Owner management must never look up Agents') },
    get(service) {
      assert.notEqual(service, 'sessionQuery')
      if (service === 'agentPresets') return { list: async () => [{ id: 'standard' }, { id: 'cordis' }] }
    },
    workingDirectory: { get: () => assert.fail('Owner management must never read a Session cwd'), defaultDirectory: temp },
    workspaceRegistry: { get: id => [workspace, other].find(w => w.id === id), list: () => [workspace, other] },
    sessionController: {
      canOpenWorkspacePath: () => true,
      workspaceDesktop: () => ({ fileManager: 'finder', available: true }),
      async openWorkspacePath(request) { opened.push(request); return { opened: true } },
    },
  }
  const registered = []
  const library = {
    async list(cwd, { presetId, global }) { return { cwd, presetId, global } },
    async targets() { return [target, personal] },
    async imported(cwd, receipt, enabled, selection) { registered.push({ cwd, receipt, enabled, selection }) },
  }
  const sources = []
  const gateway = host.createGateway(ctx, library, () => {
    const imports = createImports({ home: temp })
    return { ...imports, preview(input) { sources.push(input); return imports.preview(input) } }
  })
  const main = owner('browser-a')
  const call = (op, data = {}, peer = main) => gateway.handle(op, data, new AbortController().signal, peer)
  const value = async (op, data, peer) => {
    const result = await call(op, data, peer)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  t.after(async () => {
    await gateway.dispose()
    await rm(temp, { recursive: true, force: true })
  })
  return { temp, workspace, other, personal, target, library, registered, call, value, sources, gateway, opened,
    controller: ctx.sessionController }
}

test('owner authentication precedes dispatch and working directories are resolved by the Host', async t => {
  const h = await setup(t)
  const foreign = { ...owner('guest'), principal: { kind: 'guest' } }
  assert.equal((await h.call('list', null, foreign)).error.code, 'FORBIDDEN')
  assert.equal((await h.call('setEnabled', {})).error.code, 'INVALID_INPUT')
  assert.deepEqual(await h.value('list', { sessionId: 'active', cwd: '/forged' }), { cwd: h.temp, presetId: null, global: true })
  assert.deepEqual(await h.value('list', { sessionId: 'cold', cwd: '/forged' }), { cwd: h.temp, presetId: null, global: true })
  assert.deepEqual(await h.value('list', { presetId: 'cordis', agentPreset: 'standard' }), { cwd: h.temp, presetId: 'cordis', global: true })
  assert.deepEqual(await h.value('list', { workspaceId: 'workspace', global: true }), { cwd: h.workspace.path, presetId: null, global: false })
  assert.equal((await h.value('list', { cwd: '/forged' })).cwd, h.temp)
  assert.equal((await h.call('list', { workspaceId: 'removed' })).error.code, 'WORKSPACE_NOT_FOUND')
  assert.equal((await h.value('list', { sessionId: 'active', workspaceId: 'another' })).cwd, h.other.path)
  assert.equal((await h.value('list', { sessionId: 'removed', workspaceId: 'workspace' })).cwd, h.workspace.path)
  assert.equal((await h.call('list', { presetId: 'removed' })).error.code, 'PRESET_NOT_FOUND')
  assert.equal((await h.call('constructor', {})).error.code, 'UNKNOWN_OPERATION')
})

test('workspace marks use the owner registry independently of the selected mode and caller paths', async t => {
  const h = await setup(t)
  const dir = path.join(h.other.path, '.agents', 'skills')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'sample.md'), markdown)
  const guest = { ...owner('guest'), principal: { kind: 'guest' } }
  assert.equal((await h.call('workspacesWithSkills', {}, guest)).error.code, 'FORBIDDEN')
  assert.deepEqual(await h.value('workspacesWithSkills', { workspaceId: h.workspace.id, presetId: 'gone', path: h.temp }), [h.other.id])
})

test('automatic project import discovery uses the explicitly selected workspace', async t => {
  const h = await setup(t)
  const dir = path.join(h.workspace.path, '.claude', 'skills')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'sample.md'), markdown)
  const source = { type: 'tool', tool: 'claude', scope: 'project' }
  assert.equal((await h.call('candidates', { ...source, cwd: h.workspace.path })).error.code, 'WORKSPACE_REQUIRED')
  const { items } = await h.value('candidates', { ...source, workspaceId: h.workspace.id })
  assert.deepEqual(items.map(item => item.name), ['sample'])
})

test('creator drafts use the validated workspace and compatible preset without choosing an install target', async t => {
  const h = await setup(t)
  h.library.targets = () => assert.fail('Opening the composer must not require a skill installation directory')
  h.library.creatorPreset = (cwd, selection) => {
    assert.equal(cwd, h.workspace.path)
    assert.equal(selection.presetId, 'cordis')
    return 'standard'
  }
  assert.deepEqual(await h.value('prepareCreator', { workspaceId: h.workspace.id, presetId: 'cordis', cwd: '/forged' }), {
    workspaceId: h.workspace.id, cwd: h.workspace.path, agentPreset: 'standard',
  })
  await assert.rejects(stat(h.personal.path), { code: 'ENOENT' })
  await rename(h.workspace.path, h.workspace.path + '-moved')
  assert.equal((await h.call('prepareCreator', { workspaceId: h.workspace.id })).error.code, 'WORKSPACE_NOT_FOUND')
})

test('removal confirmation is single-use and bound to the owner peer, workspace and preset', async t => {
  const h = await setup(t)
  const plan = { id: 'visible-id', kind: 'skill', name: 'sample', scope: 'file', path: path.join(h.target.path, 'sample.md') }
  const calls = []
  h.library.prepareRemoval = async (cwd, kind, id, agent, signal) => {
    assert.deepEqual([cwd, kind, id, agent?.presetId], [h.workspace.path, 'skill', plan.id, 'standard'])
    assert.equal(signal.aborted, false)
    calls.push('prepare')
    return plan
  }
  h.library.commitRemoval = async (cwd, target, agent) => {
    assert.deepEqual([cwd, target, agent?.presetId], [h.workspace.path, plan, 'standard'])
    calls.push('commit')
    return { receipt: { id: 'receipt' }, snapshot: { items: [] } }
  }
  const scope = { workspaceId: 'workspace', presetId: 'standard' }
  const payload = { ...scope, kind: 'skill', id: plan.id, path: '/forged' }
  const guest = { ...owner('guest'), principal: { kind: 'guest' } }
  for (const operation of ['prepareRemoval', 'commitRemoval', 'listRemovals', 'restoreRemoval']) {
    assert.equal((await h.call(operation, payload, guest)).error.code, 'FORBIDDEN')
  }
  assert.deepEqual(calls, [])
  assert.equal((await h.call('prepareRemoval', { ...payload, kind: 'directory' })).error.code, 'INVALID_INPUT')
  const { token, ...confirmation } = await h.value('prepareRemoval', payload)
  assert.deepEqual(confirmation, plan)
  assert.equal((await h.call('commitRemoval', { token, ...scope, workspaceId: 'another' })).error.code, 'REMOVAL_EXPIRED')
  assert.equal((await h.call('commitRemoval', { token, ...scope, presetId: 'cordis' })).error.code, 'REMOVAL_EXPIRED')
  assert.equal((await h.call('commitRemoval', { token, ...scope }, owner('browser-b'))).error.code, 'REMOVAL_EXPIRED')
  assert.deepEqual(await h.value('commitRemoval', { token, ...scope, path: '/forged' }), { receipt: { id: 'receipt' }, snapshot: { items: [] } })
  assert.equal((await h.call('commitRemoval', { token, ...scope })).error.code, 'REMOVAL_EXPIRED')
  assert.deepEqual(calls, ['prepare', 'commit'])
})

test('package resource RPC resolves the registered workspace and chosen preset', async t => {
  const h = await setup(t)
  await writeFile(path.join(h.workspace.path, 'info.md'), 'owner resource')
  const calls = []
  h.library.list = async (cwd, selection) => {
    calls.push({ cwd, presetId: selection.presetId })
    return { items: selection.presetId === 'cordis' ? [{ package: { id: 'visible-id', root: h.workspace.path } }] : [] }
  }
  const payload = { id: 'visible-id', workspaceId: h.workspace.id, presetId: 'cordis', root: h.temp, cwd: h.temp }
  const guest = { ...owner('guest'), principal: { kind: 'guest' } }
  assert.equal((await h.call('packageEntries', payload, guest)).error.code, 'FORBIDDEN')
  assert.equal((await h.call('packageFile', { ...payload, path: 'info.md' }, guest)).error.code, 'FORBIDDEN')
  assert.equal((await h.call('setPackageEnabled', { ...payload, enabled: false }, guest)).error.code, 'FORBIDDEN')
  assert.equal(calls.length, 0)
  assert.deepEqual((await h.value('packageEntries', payload)).entries.map(entry => entry.name), ['info.md'])
  assert.equal((await h.value('packageFile', { ...payload, path: 'info.md' })).content, 'owner resource')
  const expected = { cwd: h.workspace.path, presetId: 'cordis' }
  assert.deepEqual(calls, [expected, expected])
  assert.equal((await h.call('packageFile', { ...payload, presetId: 'standard', path: 'info.md' })).error.code, 'PACKAGE_NOT_FOUND')
  h.library.setPackageEnabled = async (cwd, id, enabled, selection) => {
    assert.equal(cwd, h.workspace.path)
    assert.equal(selection.presetId, 'cordis')
    assert.equal(id, 'visible-id')
    return { items: [{ id, enabled }] }
  }
  assert.equal((await h.call('setPackageEnabled', { ...payload, enabled: 'false' })).error.code, 'INVALID_INPUT')
  assert.deepEqual(await h.value('setPackageEnabled', { ...payload, enabled: false }), { items: [{ id: 'visible-id', enabled: false }] })
})

test('only a catalog Markdown file can be opened or revealed through the native service', async t => {
  const h = await setup(t)
  const skill = path.join(h.temp, 'example.md')
  const executable = path.join(h.temp, 'other.sh')
  const alias = path.join(h.temp, 'alias.md')
  const disguised = path.join(h.temp, 'disguised.md')
  await writeFile(skill, markdown)
  await writeFile(executable, 'test fixture')
  await writeFile(disguised, '#!test-fixture')
  await symlink(executable, alias)
  const items = Object.entries({ sample: skill, executable, alias, disguised }).map(([id, path]) => ({ id, path }))
  h.library.list = async () => ({ items })
  await h.value('openItem', { id: 'sample', kind: 'file', path: executable })
  await h.value('openItem', { id: 'sample', kind: 'directory' })
  for (const id of ['unknown', 'executable', 'alias', 'disguised']) {
    assert.equal((await h.call('openItem', { id, kind: 'file' })).error.code, 'NO_LOCAL_FILE')
  }
  assert.deepEqual(h.opened, [{ path: skill }, { path: skill, action: 'reveal' }])
})

test('discovers native handlers for the scoped Markdown and revalidates explicit selections', async t => {
  const h = await setup(t)
  const skill = path.join(h.workspace.path, 'sample.md')
  await writeFile(skill, markdown)
  h.library.list = async (_cwd, selection) => ({ items: selection.presetId === 'standard' ? [{ id: 'sample', path: skill }] : [] })
  const payload = { presetId: 'standard', id: 'sample', path: '/arbitrary/other.md' }
  const guest = { ...owner('guest'), principal: { kind: 'guest' } }
  const queried = []
  let apps = [{ id: 'os:editor', name: 'Fixture Editor', default: true, icon: null }, { id: 'os:preview', name: 'Fixture Preview', default: false }]
  h.controller.workspacePathApplications = async (request, signal) => {
    signal.throwIfAborted()
    queried.push(request)
    return apps
  }
  assert.equal((await h.call('openOptions', payload, guest)).error.code, 'FORBIDDEN')
  assert.equal((await h.call('openItem', { ...payload, kind: 'file' }, guest)).error.code, 'FORBIDDEN')
  assert.deepEqual(await h.value('openOptions', { ...payload, presetId: 'cordis' }), { archived: false, applications: [], canReveal: false })
  assert.deepEqual(queried, [])
  assert.deepEqual(await h.value('openOptions', payload), {
    archived: false, canReveal: true,
    applications: [{ id: 'os:editor', name: 'Fixture Editor', isDefault: true }, { id: 'os:preview', name: 'Fixture Preview', isDefault: false }],
  })
  assert.deepEqual(queried, [{ path: skill }])
  assert.deepEqual(h.opened, [])
  await h.value('openItem', { ...payload, kind: 'file', applicationId: 'os:editor' })
  const attempt = (applicationId, kind = 'file') => h.call('openItem', { ...payload, kind, applicationId })
  assert.equal((await attempt('/arbitrary/unregistered.app')).error.code, 'APPLICATION_UNAVAILABLE')
  assert.equal((await attempt('os:editor', 'directory')).error.code, 'INVALID_INPUT')
  apps = []
  assert.equal((await attempt('os:editor')).error.code, 'APPLICATION_UNAVAILABLE')
  assert.deepEqual(await h.value('openOptions', payload), { archived: false, applications: [], canReveal: true })
  h.controller.canOpenWorkspacePath = () => false
  assert.deepEqual(await h.value('openOptions', payload), { archived: false, applications: [], canReveal: false })
  assert.equal((await attempt(undefined)).error.code, 'OPEN_UNAVAILABLE')
  assert.deepEqual(h.opened, [{ path: skill, application: 'os:editor' }])
})

test('serves an actual bundled skill and nested resources through Electron without desktop handoff', async t => {
  if (!process.versions.electron || !process.resourcesPath) return t.skip('Requires a packaged Electron installation')
  const root = path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills', 'dsh-doc')
  const entry = path.join(root, 'SKILL.md')
  if (!await stat(entry).then(() => true, () => false)) return t.skip('Requires the installed DSH archive')
  const h = await setup(t)
  const item = { id: 'builtin-archive', path: entry, resourceBase: { kind: 'directory', path: root } }
  h.library.list = async (_cwd, selection) => ({ items: selection.presetId === 'standard' ? [item] : [] })
  h.library.detail = async () => item
  h.controller.workspacePathApplications = () => assert.fail('Archive must never query desktop associations')
  const payload = { id: item.id, presetId: 'standard' }
  const guest = { ...owner('guest'), principal: { kind: 'guest' } }
  assert.equal((await h.call('skillEntries', payload, guest)).error.code, 'FORBIDDEN')
  assert.equal((await h.call('skillFile', { ...payload, path: 'SKILL.md' }, guest)).error.code, 'FORBIDDEN')
  const metadata = { root, entryPath: 'SKILL.md', canBrowse: true, archived: true }
  assert.deepEqual((await h.value('detail', payload)).files, metadata)
  const page = await h.value('skillEntries', payload)
  for (const [key, expected] of Object.entries(metadata)) assert.equal(page[key], expected)
  assert.ok(page.entries.some(entry => entry.name === 'references' && entry.kind === 'directory'))
  assert.match((await h.value('skillFile', { ...payload, path: 'SKILL.md' })).content, /name: dsh-doc/)
  const child = (await h.value('skillEntries', { ...payload, path: 'references' })).entries.find(file => file.name === 'locate-docs.md')
  assert.match((await h.value('skillFile', { ...payload, path: child.path })).content, /# Locate documentation and sources/)
  assert.deepEqual(await h.value('openOptions', payload), { archived: true, applications: [], canReveal: false })
  for (const kind of ['file', 'directory']) {
    assert.equal((await h.call('openItem', { ...payload, kind })).error.code, 'ARCHIVED_RESOURCE')
  }
  assert.deepEqual(h.opened, [])
})

test('upload validation rejects broad paths, duplicate spellings, multiple roots and invalid data', async t => {
  const h = await setup(t)
  const invalid = [
    [[encoded('../outside.md', '')], 'UNSAFE_PATH'],
    [[encoded('/absolute.md', '')], 'UNSAFE_PATH'],
    [[encoded('C:\\outside.md', '')], 'UNSAFE_PATH'],
    [[encoded('a/one', ''), encoded('a/ONE', '')], 'UNSAFE_PATH'],
    [[encoded('a/file', ''), encoded('a/file/child', '')], 'UNSAFE_PATH'],
    [[encoded('one.md', ''), encoded('two.md', '')], 'INVALID_UPLOAD'],
    [[{ path: 'a.md', base64: '!!' }], 'INVALID_UPLOAD'],
    [Array.from({ length: limits.entries + 1 }, () => encoded('a.md', '')), 'SIZE_LIMIT'],
    [[{ path: 'folder/payload.zip', base64: 'A'.repeat(4 * Math.ceil(limits.file / 3) + 4) }], 'SIZE_LIMIT'],
    [[{ path: 'payload.skill', base64: 'A'.repeat(4 * Math.ceil(limits.archive / 3) + 4) }], 'SIZE_LIMIT'],
  ]
  for (const [files, expected] of invalid) assert.equal((await h.call('upload', { files })).error.code, expected)
})

test('folder upload and previews are scoped, independently cancellable, and commit preserves resources', async t => {
  const h = await setup(t)
  const context = { workspaceId: h.workspace.id, presetId: 'standard' }
  const { uploadId } = await h.value('upload', { ...context, files: [encoded('chosen/SKILL.md', markdown), encoded('chosen/assets/sample.txt', 'payload')] })
  const source = { ...context, type: 'local', uploadId }
  assert.equal((await h.call('preview', source, owner('other-peer'))).error.code, 'PREVIEW_EXPIRED')
  assert.equal((await h.call('preview', { ...source, presetId: 'cordis' })).error.code, 'PREVIEW_EXPIRED')
  assert.equal((await h.call('preview', { ...source, workspaceId: h.other.id })).error.code, 'PREVIEW_EXPIRED')
  const first = await h.value('preview', source)
  assert.deepEqual(first.files, ['SKILL.md', 'assets/sample.txt'])
  assert.equal(first.sourcePath, 'chosen')
  const staged = h.sources.at(-1).path
  assert.equal((await h.call('preview', { ...context, type: 'local', path: staged })).error.code, 'INVALID_INPUT')
  await h.value('cancel', { ...context, token: first.token })
  const second = await h.value('preview', source)
  await h.value('cancel', { ...context, uploadId })
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  assert.equal((await h.call('preview', source)).error.code, 'PREVIEW_EXPIRED')
  const request = { ...context, token: second.token, directoryId: h.target.id, enabled: false, directory: { path: '/forged' } }
  assert.equal((await h.call('commit', request, owner('other-peer'))).error.code, 'PREVIEW_EXPIRED')
  assert.equal((await h.call('commit', { ...request, directoryId: h.temp })).error.code, 'INVALID_TARGET')
  assert.equal((await h.call('commit', { ...request, token: first.token })).error.code, 'PREVIEW_EXPIRED')
  const receipt = await h.value('commit', request)
  assert.equal(receipt.path, path.join(h.target.path, 'sample', 'SKILL.md'))
  assert.equal(receipt.sourcePath, 'chosen')
  assert.equal(receipt.enabled, false)
  assert.equal(await readFile(path.join(h.target.path, 'sample', 'assets', 'sample.txt'), 'utf8'), 'payload')
  assert.deepEqual((await h.value('commit', request)), receipt)
  assert.equal(h.registered.length, 1)
  assert.equal(h.registered[0].selection.presetId, 'standard')
  assert.equal(h.registered[0].cwd, h.workspace.path)
})

test('a conflict requires confirmation and a registration retry does not rewrite the target', async t => {
  const h = await setup(t)
  const source = path.join(h.temp, 'source.md')
  const destination = path.join(h.target.path, 'sample.md')
  await writeFile(source, markdown)
  await writeFile(destination, markdown + 'original\n')
  const { token } = await h.value('preview', { type: 'local', path: 'source.md', cwd: '/ignored' })
  const request = { token, directoryId: h.target.id, enabled: true }
  const conflict = await h.call('commit', request)
  assert.equal(conflict.error.code, 'CONFLICT')
  assert.equal(conflict.error.details.existingPath, destination)
  assert.equal(h.registered.length, 0)
  assert.match(await readFile(destination, 'utf8'), /original/)
  let attempts = 0
  h.library.imported = async () => {
    if (!attempts++) throw new Error('暂时无法登记')
    return { items: [{ path: destination, directoryId: h.target.id, enabled: false }], warnings: ['当前预设已排除此技能。'] }
  }
  const failed = await h.call('commit', { ...request, conflict: 'replace' })
  assert.equal(failed.error.code, 'REGISTRATION_FAILED')
  assert.deepEqual(failed.error.details, { path: destination, directoryId: h.target.id, enabled: true })
  assert.equal(await readFile(destination, 'utf8'), markdown)
  await writeFile(destination, markdown + 'edited after import\n')
  const registered = await h.value('commit', request)
  assert.equal(registered.replaced, true)
  assert.equal(registered.enabled, false)
  assert.equal(registered.warning, '当前预设已排除此技能。')
  assert.match(await readFile(destination, 'utf8'), /edited after import/)
  assert.equal(attempts, 2)
})

const familyFiles = () => [
  encoded('workshop/README.md', '# Workshop\n\nA fixture family.\n'),
  encoded('workshop/skills/inspect/SKILL.md', '---\nname: inspect\ndescription: Inspect files\n---\nFirst member.\n'),
  encoded('workshop/skills/check/SKILL.md', '---\nname: check\ndescription: Check files\ndisable-model-invocation: true\n---\nSecond member.\n'),
  encoded('workshop/shared/input.txt', 'shared fixture'),
]

test('a family import retains a committed receipt across partial registration and respects replacement confirmation', async t => {
  const h = await setup(t)
  const assets = Array.from({ length: 105 }, (_, i) => encoded(`workshop/shared/resource-${i}.txt`, `asset ${i}`))
  const { uploadId } = await h.value('upload', { files: [...familyFiles(), ...assets] })
  const source = { type: 'local', uploadId }
  const preview = await h.value('preview', source)
  assert.equal(preview.kind, 'family')
  assert.equal(preview.members.length, 2)
  assert.equal(preview.targetRelativePath, preview.family.id)
  let attempts = 0
  const registeredPkg = { id: 'pkg', root: path.join(h.target.path, preview.family.id), label: preview.name, enabled: true }
  h.library.imported = async (_cwd, receipt, enabled) => {
    attempts++
    assert.equal(enabled, undefined)
    const source = attempts === 1 ? receipt.members.slice(0, 1) : receipt.members
    return { importedPackage: { ...registeredPkg, enabled: receipt.family.enabled }, importedItems: source.map(member => ({
      id: `skill-${member.name}`, package: registeredPkg, name: member.name, enabled: receipt.family.enabled && member.name === 'inspect',
    })) }
  }
  const request = { token: preview.token, directoryId: h.target.id }
  const failed = await h.call('commit', request)
  assert.equal(failed.error.code, 'REGISTRATION_FAILED')
  assert.equal(failed.error.details.path, registeredPkg.root)
  assert.equal(failed.error.details.memberCount, 2)
  const shared = path.join(registeredPkg.root, 'shared', 'input.txt')
  await writeFile(shared, 'edited while registration was pending')
  assert.equal((await h.call('commit', { ...request, directoryId: h.personal.id })).error.code, 'ALREADY_SAVED')
  const receipt = await h.value('commit', request)
  assert.equal(receipt.memberCount, 2)
  assert.deepEqual(receipt.members.map(member => [member.name, member.enabled]).sort(), [['check', false], ['inspect', true]])
  assert.equal(receipt.familyRoot, registeredPkg.root)
  assert.equal(receipt.package.id, 'pkg')
  assert.equal(receipt.sourcePath, 'workshop')
  assert.equal(await readFile(shared, 'utf8'), 'edited while registration was pending')
  assert.equal(await readFile(path.join(registeredPkg.root, 'shared', 'resource-104.txt'), 'utf8'), 'asset 104')
  assert.deepEqual(await h.value('commit', request), receipt)
  assert.equal(attempts, 2)

  const next = await h.value('preview', source)
  const update = { token: next.token, directoryId: h.target.id, enabled: false }
  assert.equal((await h.call('commit', update)).error.code, 'CONFLICT')
  const replaced = await h.value('commit', { ...update, conflict: 'replace' })
  assert.equal(replaced.replaced, true)
  assert.equal(replaced.enabled, false)
  assert.ok(replaced.members.every(member => member.enabled === false))
  assert.equal(await readFile(shared, 'utf8'), 'shared fixture')
})

test('expired and disposed uploads are removed without writing a skill', async t => {
  const h = await setup(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  async function uploadedSource() {
    const { uploadId } = await h.value('upload', { files: [encoded('demo.md', markdown)] })
    const descriptor = { type: 'local', uploadId }
    const { token } = await h.value('preview', descriptor)
    return { path: h.sources.at(-1).path, descriptor, token }
  }
  const first = await uploadedSource()
  now += 15 * 60_000 + 1
  assert.equal((await h.call('preview', first.descriptor)).error.code, 'PREVIEW_EXPIRED')
  assert.equal((await h.call('commit', { token: first.token, directoryId: h.target.id })).error.code, 'PREVIEW_EXPIRED')
  await assert.rejects(stat(first.path), { code: 'ENOENT' })
  const second = await uploadedSource()
  await h.gateway.dispose()
  await assert.rejects(stat(second.path), { code: 'ENOENT' })
  assert.equal((await h.call('list')).error.code, 'CANCELLED')
})

test('cancelling an upload preserves a directory that replaced its staging path', async t => {
  const h = await setup(t)
  const { uploadId } = await h.value('upload', { files: [encoded('demo.md', markdown)] })
  await h.value('preview', { type: 'local', uploadId })
  const directory = path.dirname(h.sources.at(-1).path)
  assert.equal(path.dirname(directory), await realpath(tmpdir()))
  assert.match(path.basename(directory), /^dsh-skill-manager-upload-/)
  await rename(directory, path.join(h.temp, 'relocated'))
  await mkdir(directory)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const otherFile = path.join(directory, 'other.txt')
  await writeFile(otherFile, 'another process owns this directory')
  await h.value('cancel', { uploadId })
  assert.equal(await readFile(otherFile, 'utf8'), 'another process owns this directory')
})

test('installed Connection and filesystem registry import, toggle and read single skills and families over authenticated RPC', async t => {
  const { Context } = hostRequire('@deepseek-ai/cordis')
  const connection = hostRequire('@deepseek-ai/dsh-client-connection')
  const { Loader } = hostRequire('@deepseek-ai/cordis-plugin-loader')
  const { AgentPresetRegistry } = hostRequire('@deepseek-ai/dsh-agent-preset-registry')
  const { createScope } = hostRequire('@deepseek-ai/dsh-scope')
  const { SkillRegistry } = hostRequire('@deepseek-ai/dsh-skill')
  const filesystem = hostRequire('@deepseek-ai/dsh-skill-filesystem')
  const temp = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-skill-manager-transport-test-'))
  const cwd = path.join(temp, 'project')
  const dshHome = path.join(temp, 'dsh')
  const bundledSkillDir = path.join(temp, 'bundled')
  const agentsHome = path.join(temp, 'agents')
  await Promise.all([cwd, bundledSkillDir, agentsHome].map(directory => mkdir(directory)))
  await writeFile(path.join(cwd, '.git'), 'test marker\n')
  const projectSkills = path.join(cwd, '.agents', 'skills')
  await mkdir(projectSkills, { recursive: true })
  await writeFile(path.join(projectSkills, 'project-only.md'), markdown.replace('name: sample', 'name: project-only'))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    await rm(temp, { recursive: true, force: true })
  })
  const routes = new Map()
  const workspaces = [{ id: 'project', path: cwd }, { id: 'empty', path: agentsHome }]
  const fixtures = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { get: () => assert.fail('Owner management must never look up Agents') }, workingDirectory: { defaultDirectory: cwd },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(workspace => workspace.id === id) },
    sessionController: { canOpenWorkspacePath: () => false },
    tools: { register: () => () => {} },
  }
  for (const [key, service] of Object.entries(fixtures)) { root.provide(key); root.set(key, service) }
  await root.plugin(SkillRegistry)
  await root.plugin(filesystem, { dshHome, agentsHome, bundledSkillDir, watch: false })
  await root.plugin(connection)
  const plugin = await root.plugin(host)
  const resource = routes.get('/dsh-skill-manager')
  assert.equal(resource?.auth, 'required')
  assert.equal(routes.get('/api').auth, 'required')

  async function rpc(method, payload = {}, peer = root.connection.browserPeer) {
    const message = { type: 'client-request', rpcId: 'wire-test', method, payload }
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]), {
      method: 'POST', url: `/dsh-skill-manager/${method}`, headers: { 'content-type': 'application/json' },
    })
    const chunks = []
    const response = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback() } })
    response.writeHead = code => assert.equal(code, 200)
    await resource.handler(request, response, peer)
    const result = JSON.parse(Buffer.concat(chunks))
    assert.equal(result.type, 'server-response')
    assert.equal(result.rpcId, message.rpcId)
    return result.result
  }

  async function value(method, payload) {
    const result = await rpc(method, payload)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }

  const guest = root.connection.createPeer({ principal: { kind: 'guest' } })
  assert.equal((await rpc('list', {}, guest)).error.code, 'FORBIDDEN')
  assert.equal((await rpc('prepareCreator', {}, guest)).error.code, 'FORBIDDEN')
  assert.deepEqual(await value('workspacesWithSkills'), ['project'])
  const globalView = await value('list')
  assert.equal(globalView.items.some(item => item.name === 'project-only'), false)
  const projectView = await value('list', { workspaceId: 'project' })
  assert.equal(projectView.items.find(item => item.name === 'project-only')?.source, 'project-agents')
  assert.ok(projectView.items.some(item => item.name === 'skill-creator'))
  const [creatorSkill] = globalView.items
  assert.equal(creatorSkill.name, 'skill-creator')
  assert.equal(creatorSkill.category, 'provided')
  assert.equal(creatorSkill.canRemove, false)
  assert.deepEqual(creatorSkill.invocation, { modelInvocable: false, userInvocable: true })
  assert.match((await value('detail', { id: creatorSkill.id })).content, /创建或改进 DSH 技能/)
  const targetId = (await value('targets')).find(row => row.kind === 'personal').id
  const { uploadId } = await value('upload', { files: [encoded('demo.md', markdown)] })
  const { token } = await value('preview', { type: 'local', uploadId })
  const receipt = await value('commit', { token, directoryId: targetId, enabled: false })
  assert.equal(receipt.enabled, false)
  assert.equal(receipt.path, path.join(dshHome, 'skills', 'sample.md'))
  const item = (await value('list')).items.find(row => row.name === 'sample')
  assert.equal(item.name, 'sample')
  assert.equal(item.enabled, false)
  await value('setEnabled', { id: item.id, enabled: true })
  const detail = await value('detail', { id: item.id })
  assert.equal(detail.enabled, true)
  assert.match(detail.content, /A skill for this test/)
  assert.deepEqual(detail.files, { root: path.dirname(receipt.path), entryPath: 'sample.md', canBrowse: false, archived: false })
  assert.deepEqual((await value('skillEntries', { id: item.id })).entries.map(entry => entry.name), ['sample.md'])
  assert.match((await value('skillFile', { id: item.id, path: 'sample.md' })).content, /A skill for this test/)

  const familyUpload = await value('upload', { files: familyFiles() })
  const preview = await value('preview', { type: 'upload', uploadId: familyUpload.uploadId })
  assert.equal(preview.kind, 'family')
  const family = await value('commit', { token: preview.token, directoryId: targetId })
  assert.equal(family.memberCount, 2)
  assert.equal(family.package.root, family.familyRoot)
  assert.equal(family.package.canToggle, true)
  assert.deepEqual(family.members.map(member => [member.name, member.enabled]).sort(), [['check', false], ['inspect', true]])
  const packageId = family.package.id
  const listed = await value('packageEntries', { id: packageId })
  assert.ok(listed.entries.some(entry => entry.path === 'shared' && entry.kind === 'directory'))
  assert.equal((await value('packageFile', { id: packageId, path: 'shared/input.txt' })).content, 'shared fixture')
  const member = family.members.find(member => member.name === 'inspect')
  const memberDetail = await value('detail', { id: member.id })
  assert.deepEqual(memberDetail.files, { root: path.dirname(memberDetail.path), entryPath: 'SKILL.md', canBrowse: true, archived: false })
  assert.equal((await rpc('skillFile', { id: member.id, path: 'shared/input.txt' })).error.code, 'RESOURCE_NOT_FOUND')
  const off = await value('setPackageEnabled', { id: packageId, enabled: false })
  assert.deepEqual(off.items.filter(item => item.package?.id === packageId).map(item => item.enabled), [false, false])
  const existing = await value('preview', { type: 'upload', uploadId: familyUpload.uploadId })
  const update = { token: existing.token, directoryId: targetId }
  assert.equal((await rpc('commit', update)).error.code, 'CONFLICT')
  const replaced = await value('commit', { ...update, conflict: 'replace' })
  assert.equal(replaced.enabled, false)
  assert.equal(replaced.package.id, packageId)
  const on = await value('setPackageEnabled', { id: packageId, enabled: true })
  assert.deepEqual(on.items.filter(item => item.package?.id === packageId).map(item => [item.name, item.enabled]).sort(), [['check', false], ['inspect', true]])
  assert.equal((await rpc('prepareRemoval', { id: member.id, kind: 'skill' })).error.code, 'REMOVAL_NOT_ALLOWED')
  const plan = await value('prepareRemoval', { id: packageId, kind: 'package' })
  assert.equal(plan.scope, 'directory')
  assert.equal(plan.memberCount, 2)
  const removed = await value('commitRemoval', { token: plan.token })
  assert.equal(removed.snapshot.items.some(item => item.package?.id === packageId), false)
  assert.deepEqual((await value('listRemovals')).map(entry => entry.id), [removed.receipt.id])
  const restored = await value('restoreRemoval', { id: removed.receipt.id })
  assert.equal(restored.receipt.canRestore, false)
  assert.equal(restored.snapshot.items.filter(item => item.package?.id === packageId).length, 2)
  assert.deepEqual(await value('listRemovals'), [])
  assert.equal((await value('packageFile', { id: packageId, path: 'shared/input.txt' })).content, 'shared fixture')
  root.provide('sessionProjections', { register: () => ({}) })
  root.provide('sessionQuery', { observeSession() { assert.fail('Owner management must never observe a Session') } })
  await root.plugin(Loader)
  await root.plugin(AgentPresetRegistry)
  const releaseStandard = await root.agentPresets.register({ id: 'standard', order: 0, plugins: [] })
  const releaseCreator = await root.agentPresets.register({ id: 'cordis', name: '创造模式', order: 1, plugins: [] })
  const creatorLease = await root.agentPresets.acquireScope('cordis')
  const creatorScope = createScope(root, creatorLease.key)
  const office = await creatorScope.ctx.plugin(hostRequire('@deepseek-ai/dsh-skill-office'), {})
  try {
    const defaultView = await value('list')
    assert.deepEqual(defaultView.mode, { id: null, source: 'all' })
    const stale = { sessionId: 'cold-creator', agentPreset: 'standard', cwd: '/ignored-ui-value' }
    assert.deepEqual(await value('list', stale), defaultView)
    assert.deepEqual(defaultView.modes, [{ id: 'standard' }, { id: 'cordis', name: '创造模式' }])
    const creator = { presetId: 'cordis' }
    const creatorView = await value('list', creator)
    assert.deepEqual(creatorView.mode, { id: 'cordis', name: '创造模式', source: 'preset' })
    assert.equal(creatorView.cwd, cwd)
    const row = creatorView.items.find(item => item.name === 'office')
    const request = { ...creator, id: row?.id }
    const allRow = defaultView.items.find(item => item.id === row?.id)
    assert.deepEqual(allRow.modeStates.map(state => [state.id, state.available]), [['standard', false], ['cordis', true]])
    assert.equal(defaultView.items.filter(item => item.name === 'sample').length, 1)
    const switched = await value('setEnabled', { ...creator, id: item.id, enabled: false })
    assert.deepEqual(switched.mode, creatorView.mode)
    assert.equal(switched.items.find(candidate => candidate.id === item.id).modeStates[0].enabled, false)
    assert.deepEqual((await value('refresh', stale)).items.find(candidate => candidate.id === item.id).modeStates
      .map(state => [state.id, state.enabled]), [['standard', false], ['cordis', false]])
    assert.ok(row.path.endsWith(path.join('assets', 'office', 'SKILL.md')))
    const detail = await value('detail', request)
    assert.deepEqual(detail.mode, creatorView.mode)
    const archived = Boolean(process.versions.electron && process.resourcesPath && row.path.startsWith(path.join(process.resourcesPath, 'app.asar') + path.sep))
    const meta = { root: path.dirname(row.path), entryPath: 'SKILL.md', canBrowse: true, archived }
    assert.deepEqual(detail.files, meta)
    assert.match(detail.content, /## Python environment/)
    assert.equal((await value('detail', { id: row.id })).content, detail.content)
    const files = await value('skillEntries', request)
    assert.equal(files.root, meta.root)
    assert.equal(files.entryPath, meta.entryPath)
    assert.deepEqual(files.entries.map(({ name, kind }) => ({ name, kind })), [{ name: 'SKILL.md', kind: 'file' }])
    const raw = await value('skillFile', { ...request, path: 'SKILL.md' })
    assert.match(raw.content, /name: office/)
    assert.doesNotMatch(raw.content, /## Python environment/)
    assert.deepEqual(await value('openOptions', request), { archived, applications: [], canReveal: false })
    assert.equal((await rpc('openItem', { ...request, kind: 'directory' })).error.code, archived ? 'ARCHIVED_RESOURCE' : 'OPEN_UNAVAILABLE')
    assert.equal((await rpc('skillEntries', { id: row.id, presetId: 'standard' })).error.code, 'NO_LOCAL_FILE')
    assert.equal((await value('skillFile', { id: row.id, path: 'SKILL.md' })).content, raw.content)
    assert.equal((await value('packageFile', { ...creator, id: packageId, path: 'shared/input.txt' })).content, 'shared fixture')
  } finally {
    await office.dispose()
    await creatorScope.dispose()
    await creatorLease[Symbol.asyncDispose]()
    await releaseCreator()
    await releaseStandard()
  }
  await plugin.dispose()
  assert.equal(await root.skills.get('skill-creator', { cwd }), undefined)
  assert.deepEqual([...routes.keys()], ['/api'])
})
