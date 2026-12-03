import assert from 'node:assert/strict'
import test from 'node:test'
import { createManagerApi } from '../client-bridge.mjs'
import { limits } from '../import-limits.mjs'

function fixture() {
  const calls = []
  const rpc = { async call(_channel, operation, params) {
    calls.push({ operation, params })
    return { ok: true, value: operation === 'upload' ? { uploadId: 'stage' } : {} }
  } }
  const api = createManagerApi({ connection: { rpc } }, { sessionId: 'ignored', workspaceId: 'w', presetId: 'cordis' }, null, new AbortController().signal)
  return { api, calls }
}

test('browser drops keep a large unpacked family together with its shared files', async () => {
  const { api, calls } = fixture()
  const files = Array.from({ length: 105 }, (_, i) => {
    const file = new File(['hello'], 'guide.md')
    Object.defineProperty(file, 'webkitRelativePath', { value: `suite/docs/${i}/guide.md` })
    return file
  })
  assert.deepEqual(await api.dropped({ files }), { type: 'upload', uploadId: 'stage', name: 'suite' })
  assert.deepEqual(calls[0].params.files.map(row => row.path), files.map(file => file.webkitRelativePath))
  assert.equal(calls[0].params.files[0].base64, 'aGVsbG8=')
})

test('upload limits distinguish a selected archive from an embedded archive in a folder', async () => {
  const { api, calls } = fixture()
  for (const [path, size] of [['suite.skill', limits.archive + 1], ['pkg/files/suite.zip', limits.file + 1]]) {
    const file = { name: path.split('/').at(-1), webkitRelativePath: path, size }
    await assert.rejects(api.dropped({ files: [file] }), { code: 'UPLOAD_LIMIT' })
  }
  assert.equal(calls.length, 0)
})

test('family imports preserve the source gate and owner changes carry the management view', async () => {
  const { api, calls } = fixture()
  await api.commit({ token: 'p', directoryId: 'custom' })
  assert.deepEqual(calls[0], { operation: 'commit', params: { token: 'p', directoryId: 'custom', workspaceId: 'w', presetId: 'cordis' } })
  await api.setPackageEnabled('installed-family', false)
  assert.deepEqual(calls[1], { operation: 'setPackageEnabled', params: { id: 'installed-family', enabled: false, workspaceId: 'w', presetId: 'cordis' } })
})

test('inventory, skill resources and desktop opening use the same explicit view', async () => {
  const { api, calls } = fixture()
  await api.list()
  await api.detail('skill')
  await api.skillEntries('skill')
  await api.skillEntries('skill', 'docs', 100)
  await api.skillFile('skill', 'docs/nested.md')
  await api.openOptions('skill')
  await api.openItem('skill', 'directory')
  await api.openItem('skill', 'file', 'os:editor')
  assert.deepEqual(calls, [
    { operation: 'list', params: {} },
    { operation: 'detail', params: { id: 'skill' } },
    { operation: 'skillEntries', params: { id: 'skill', path: '', offset: 0 } },
    { operation: 'skillEntries', params: { id: 'skill', path: 'docs', offset: 100 } },
    { operation: 'skillFile', params: { id: 'skill', path: 'docs/nested.md' } },
    { operation: 'openOptions', params: { id: 'skill' } },
    { operation: 'openItem', params: { id: 'skill', kind: 'directory' } },
    { operation: 'openItem', params: { id: 'skill', kind: 'file', applicationId: 'os:editor' } },
  ].map(({ operation, params }) => ({ operation, params: { ...params, workspaceId: 'w', presetId: 'cordis' } })))
})

test('the default view sends neither a workspace nor a mode and does not access sessions', async () => {
  const calls = []
  const ctx = {
    connection: { rpc: { async call(_channel, operation, params) {
      calls.push({ operation, params })
      return { ok: true, value: {} }
    } } },
    get sessions() { assert.fail('The manager only accesses sessions for explicit creation') },
  }
  const api = createManagerApi(ctx, { workspaceId: '', presetId: '' }, null, new AbortController().signal)
  await api.list()
  await api.workspacesWithSkills()
  await api.refresh()
  assert.deepEqual(calls, ['list', 'workspacesWithSkills', 'refresh'].map(operation => ({ operation, params: {} })))
})

function creatorFixture({ target = { workspaceId: 'project', cwd: '/project', agentPreset: 'standard' }, onPrepare, onCreate, onDraft, onOpen } = {}) {
  const calls = []
  const panel = new AbortController()
  const navigation = new AbortController()
  const binding = { sessionId: 'new-session', get session() { assert.fail('the manager must never submit or inspect the Session') } }
  const ctx = {
    layout: { beginNavigation: () => navigation.signal },
    connection: { rpc: { async call(_channel, operation, params) {
      calls.push([operation, params])
      return onPrepare ? onPrepare() : { ok: true, value: target }
    } } },
    sessions: {
      async create(input) { calls.push(['create', input]); return onCreate ? onCreate() : binding.sessionId },
      retain(id, options) {
        calls.push(['retain', id, options])
        return { binding, release: () => calls.push(['release', id]) }
      },
    },
    conversation: { input: { requestDraftInitialization(actual, options) {
      assert.equal(actual, binding)
      calls.push(['draft', options])
      return onDraft?.() ?? 'applied'
    } } },
    uiWorkspace: { openSession(id) { calls.push(['openSession', id]); onOpen?.() } },
  }
  const selection = { workspaceId: target.workspaceId, presetId: 'memory-chat' }
  const api = createManagerApi(ctx, selection, null, panel.signal)
  return { api, calls, navigation, panel }
}

test('the create entry opens only a new editable draft in the selected workspace and compatible mode', async () => {
  const { api, calls } = creatorFixture()
  const click = api.openCreatorDraft()
  assert.equal(api.openCreatorDraft(), click)
  await click
  // Even if a second click lands just before the management panel unmounts.
  assert.equal(api.openCreatorDraft(), click)
  assert.deepEqual(calls, [
    ['prepareCreator', { workspaceId: 'project', presetId: 'memory-chat' }],
    ['create', { workspaceId: 'project', agentPreset: 'standard' }],
    ['retain', 'new-session', { source: 'controllerOperation' }],
    ['draft', { prompt: '/skill-creator 帮我创建一个技能，需求是：', whenDraftExists: 'keep' }],
    ['openSession', 'new-session'],
    ['release', 'new-session'],
  ])
})

test('global creation opens an editable cross-workspace skill draft from the validated native directory', async () => {
  const { api, calls } = creatorFixture({ target: { cwd: '/native-default', agentPreset: 'standard' } })
  await api.openCreatorDraft()
  assert.deepEqual(calls.slice(0, 2), [
    ['prepareCreator', { presetId: 'memory-chat' }],
    ['create', { cwd: '/native-default', agentPreset: 'standard' }],
  ])
  assert.match(calls.find(([event]) => event === 'draft')[1].prompt, /^\/skill-creator .*DSH 个人技能目录.*跨工作区/)
})

test('Host refusal to select a compatible mode creates no Session', async () => {
  const refusal = { code: 'CREATOR_UNAVAILABLE', message: '没有可用的技能创建模式。' }
  const { api, calls } = creatorFixture({ onPrepare: () => ({ ok: false, error: refusal }) })
  await assert.rejects(api.openCreatorDraft(), refusal)
  assert.deepEqual(calls.map(([operation]) => operation), ['prepareCreator'])
})

test('switching workspaces before preparation resolves skips Session creation', async () => {
  const { promise, resolve } = Promise.withResolvers()
  const { api, calls, panel } = creatorFixture({ onPrepare: () => promise })
  const click = api.openCreatorDraft()
  panel.abort()
  resolve({ ok: true, value: { workspaceId: 'project', agentPreset: 'standard' } })
  await assert.rejects(click, { name: 'AbortError' })
  assert.deepEqual(calls.map(([operation]) => operation), ['prepareCreator'])
})

test('a later host navigation cannot be overwritten by delayed creation', async () => {
  const { promise, resolve } = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { api, calls, navigation } = creatorFixture({ onCreate() { started.resolve(); return promise } })
  const click = api.openCreatorDraft()
  await started.promise
  navigation.abort()
  resolve('new-session')
  await assert.rejects(click, { name: 'AbortError' })
  assert.deepEqual(calls.map(([operation]) => operation), ['prepareCreator', 'create'])
})

test('a blocked draft is not displayed, and retry uses the known blank without overwriting a preserved draft', async () => {
  const results = ['blocked', 'preserved', 'applied']
  const { api, calls } = creatorFixture({ onDraft: () => results.shift() })
  await assert.rejects(api.openCreatorDraft(), { code: 'DRAFT_UNAVAILABLE' })
  await assert.rejects(api.openCreatorDraft(), { code: 'DRAFT_UNAVAILABLE' })
  assert.equal(calls.filter(([operation]) => operation === 'openSession').length, 0)
  await api.openCreatorDraft()
  assert.deepEqual(calls.map(([operation]) => operation), [
    'prepareCreator', 'create', 'retain', 'draft', 'release',
    'retain', 'draft', 'release', 'retain', 'draft', 'openSession', 'release',
  ])
})

test('a failed reveal retries the same already initialized draft without resetting it', async () => {
  let opening = 0
  const { api, calls } = creatorFixture({ onOpen() { if (++opening === 1) throw new Error('open failed') } })
  await assert.rejects(api.openCreatorDraft(), /open failed/)
  await api.openCreatorDraft()
  assert.deepEqual(calls.map(([operation]) => operation), [
    'prepareCreator', 'create', 'retain', 'draft', 'openSession', 'release',
    'retain', 'openSession', 'release',
  ])
})

test('removal previews and recovery stay bound to the visible owner without sending file paths', async () => {
  const calls = []
  const owner = { workspaceId: 'w', presetId: 'p' }
  const controller = new AbortController()
  const plan = { kind: 'skill', id: 'example', name: 'example', token: 'proof', scope: 'file', path: '/skills/example.md' }
  const receipt = { id: 'receipt', kind: 'skill', name: plan.name, path: plan.path, canRestore: true }
  const result = { receipt, snapshot: { items: [], directories: [] } }
  const rpc = { async call(channel, operation, params, signal) {
    calls.push({ channel, operation, params, signal })
    if (operation === 'restoreRemoval') {
      return { ok: false, error: { code: 'TARGET_OCCUPIED', message: '原位置已有文件。', details: { path: '/skills/example.md' } } }
    }
    return { ok: true, value: { prepareRemoval: plan, commitRemoval: result, listRemovals: [receipt] }[operation] }
  } }
  const api = createManagerApi({ connection: { rpc } }, owner, null, controller.signal)
  assert.deepEqual(await api.prepareRemoval('skill', 'example'), plan)
  assert.deepEqual(await api.commitRemoval('proof'), result)
  assert.deepEqual(await api.listRemovals(), [receipt])
  await assert.rejects(api.restoreRemoval('receipt'), {
    code: 'TARGET_OCCUPIED', message: '原位置已有文件。', details: { path: '/skills/example.md' },
  })
  assert.deepEqual(calls, [
    { channel: '/dsh-skill-manager', operation: 'prepareRemoval', params: { kind: 'skill', id: 'example', ...owner }, signal: controller.signal },
    { channel: '/dsh-skill-manager', operation: 'commitRemoval', params: { token: 'proof', ...owner }, signal: undefined },
    { channel: '/dsh-skill-manager', operation: 'listRemovals', params: owner, signal: controller.signal },
    { channel: '/dsh-skill-manager', operation: 'restoreRemoval', params: { id: 'receipt', ...owner }, signal: undefined },
  ])
  controller.abort()
  for (const call of [() => api.prepareRemoval('skill', 'example'), () => api.commitRemoval('proof'),
    () => api.listRemovals(), () => api.restoreRemoval('receipt')]) {
    await assert.rejects(async () => call(), { name: 'AbortError' })
  }
  assert.equal(calls.length, 4)
})

test('an abandoned selection cannot publish a delayed deletion token', async () => {
  const controller = new AbortController()
  let answer
  let requestParams
  const rpc = { call: (_channel, _operation, params) => new Promise(resolve => {
    requestParams = params
    answer = resolve
  }) }
  const api = createManagerApi({ connection: { rpc } }, { workspaceId: 'w', presetId: 'first-mode' }, null, controller.signal)
  const request = api.prepareRemoval('package', 'package')
  controller.abort()
  answer({ ok: true, value: { token: 'stale-proof' } })
  await assert.rejects(request, { name: 'AbortError' })
  assert.deepEqual(requestParams, { kind: 'package', id: 'package', workspaceId: 'w', presetId: 'first-mode' })
})
