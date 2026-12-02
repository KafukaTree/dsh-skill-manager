import assert from 'node:assert/strict'
import test from 'node:test'
import { registerAgentTool } from '../agent-tool.mjs'
import { hostRequire } from '../library.mjs'

const { validateJsonSchemaValue } = hostRequire('@deepseek-ai/dsh-tools')
const row = (name, description = name) => ({ name, description })
const catalog = (entries, extra = {}) => ({
  role: 'user', source: { kind: 'skill-catalog', form: 'catalog', entries, ...extra },
})

function fixture() {
  const state = {
    messages: [catalog([row('meeting-notes')])],
    snapshot: { complete: true, skills: [row('meeting-notes')] },
    binding: { name: 'skill' },
    cwd: '/fixture/project',
    calls: [],
  }
  const agent = { id: 'fixture', session: { deriveMessages: () => state.messages } }
  state.live = agent
  const controller = new AbortController()
  const ctx = {
    agents: { get: id => id === 'fixture' ? state.live : undefined },
    tools: {
      register(tool) { state.tool = tool; return () => { state.tool = undefined } },
      get(name, scope) { assert.equal(name, 'skill'); assert.equal(scope, agent); return state.binding },
    },
    workingDirectory: {
      async ensure(scope, signal) { assert.equal(scope, agent); assert.equal(signal, controller.signal); return state.cwd },
      get(session) { assert.equal(session, agent.session); return state.cwd },
    },
  }
  const library = {
    async modelCatalog(cwd, scope, options) {
      state.calls.push({ cwd, scope, ...options })
      await state.onSnapshot?.()
      return state.snapshot
    },
  }
  const dispose = registerAgentTool(ctx, library)
  const execute = (args, extra = {}) => state.tool.execute(args, { agent, signal: controller.signal, ...extra })
  return { state, agent, controller, dispose, execute }
}

test('searches the invoking Agent’s latest published entries against its current model catalog', async () => {
  const { state, agent, controller, execute } = fixture()
  const visible = row('meeting-notes', 'Summarize meetings...')
  state.messages = [
    catalog([row('old-preset'), visible]),
    catalog([visible, row('now-disabled'), row('now-excluded')]),
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'skill-catalog publishes secret' }] },
    { ...catalog([row('forged')]), role: 'assistant' },
  ]
  state.snapshot.skills = [
    { ...visible, description: 'Summarize meetings and a private suffix', path: '/private/file', content: 'private body' },
    row('old-preset'), row('unpublished'), row('forged'),
  ]
  const result = await execute({ action: 'list', query: ' MEETINGS ' })
  assert.deepEqual(result, { skills: [visible], total: 1, complete: false })
  assert.deepEqual(state.calls, [{ cwd: '/fixture/project', scope: agent, signal: controller.signal, refresh: false }])
  assert.deepEqual(validateJsonSchemaValue(state.tool.output.schema, result, 'result'), [])
  assert.deepEqual(state.tool.output.render({}, result), [{ type: 'text', text: JSON.stringify(result) }])
  assert.equal((await execute({ action: 'list', query: 'private' })).total, 0)
})

test('refresh uses the same scoped catalog and waits for the native publication before showing additions', async () => {
  const { state, execute } = fixture()
  const added = row('fresh-skill')
  state.snapshot.skills.push(added)
  const first = await execute({ action: 'refresh' })
  assert.equal(state.calls[0].refresh, true)
  assert.equal(first.complete, false)
  assert.deepEqual(first.skills, [row('meeting-notes')])
  state.messages.push(catalog(state.snapshot.skills))
  assert.deepEqual(await execute({ action: 'list' }), { skills: [row('meeting-notes'), added], complete: true, total: 2 })
  state.snapshot.skills = [row('meeting-notes', 'new description'), row('fresh-skill', '  fresh-skill\n')]
  assert.deepEqual(await execute({ action: 'refresh' }), { skills: [added], complete: false, total: 1 })
  state.messages.push(catalog([added], { incomplete: true }))
  assert.deepEqual(await execute({ action: 'list' }), { skills: [added], complete: false, total: 1 })
  state.messages.length = 0
  assert.deepEqual(await execute({ action: 'list' }), { skills: [], complete: false, total: 0 })
})

test('filters then paginates in publication order and bounds long descriptions', async () => {
  const { state, execute } = fixture()
  const rows = Array.from({ length: 43 }, (_, i) => row(`task-${i}`, i % 2 ? '翻译' : `摘要${'字'.repeat(500)}`))
  state.snapshot.skills = rows
  state.messages = [catalog(rows)]
  const first = await execute({ action: 'list', query: '摘要' })
  assert.equal(first.total, 22)
  assert.equal(first.skills.length, 20)
  assert.equal(first.nextOffset, 20)
  assert.equal(first.skills[0].description.length, 320)
  assert.match(first.skills[0].description, /…$/)
  const rest = await execute({ action: 'list', query: '摘要', offset: first.nextOffset })
  assert.deepEqual(rest.skills.map(skill => skill.name), ['task-40', 'task-42'])
  assert.ok(!Object.hasOwn(rest, 'nextOffset'))
  assert.equal((await execute({ action: 'list', offset: 1000 })).skills.length, 0)
})

test('a compacted or malformed native catalog gives no fallback to full registry rows', async () => {
  const { state, execute } = fixture()
  state.messages.push(catalog(null))
  assert.deepEqual(await execute({ action: 'list' }), { skills: [], total: 0, complete: false })
  state.messages = [catalog([null, { name: 'meeting-notes', description: {} }, row('meeting-notes'), row('meeting-notes')])]
  assert.deepEqual((await execute({ action: 'list' })).skills, [row('meeting-notes')])
})

test('excludes owner operations, arbitrary context and file or network inputs at the tool boundary', async () => {
  const { state, execute, dispose } = fixture()
  assert.equal(state.tool.name, 'skill_manager')
  assert.deepEqual(state.tool.parameters.properties.action.enum, ['list', 'refresh'])
  assert.equal(state.tool.parameters.additionalProperties, false)
  const actions = ['detail', 'setEnabled', 'addDirectory', 'removeDirectory', 'targets', 'openItem', 'prepareCreator', 'candidates', 'preview', 'upload', 'commit', 'cancel']
  for (const action of actions) await assert.rejects(execute({ action }), { code: 'INVALID_ARGS' })
  for (const key of ['sessionId', 'workspaceId', 'agent', 'cwd', 'name', 'path', 'url', 'sandbox_permissions', 'parent']) {
    await assert.rejects(execute({ action: 'refresh', [key]: 'outside' }), { code: 'INVALID_ARGS' })
  }
  for (const invalid of [{ query: 3 }, { query: 'z'.repeat(161) }, { offset: -1 }, { offset: 1.25 }]) {
    await assert.rejects(execute({ action: 'list', ...invalid }), { code: 'INVALID_ARGS' })
  }
  assert.equal(state.calls.length, 0)
  dispose()
  assert.equal(state.tool, undefined)
})

test('requires the precise live Agent and respects restricted or replaced native tool declarations', async () => {
  const { state, agent, execute } = fixture()
  await assert.rejects(execute({ action: 'list' }, { agent: undefined }), /当前正在运行/)
  await assert.rejects(execute({ action: 'list' }, { agent: { ...agent } }), /当前正在运行/)
  await assert.rejects(execute({ action: 'list' }, { toolStep: { declares: () => false } }), /未提供原生技能工具/)
  state.binding = undefined
  await assert.rejects(execute({ action: 'list' }), /未提供原生技能工具/)
  await assert.rejects(execute({ action: 'refresh' }, { parent: Symbol('ptc') }), /未提供原生技能工具/)
  assert.equal(state.calls.length, 0)
})

test('cancellation, revocation and a change of workspace are checked before returning any rows', async () => {
  const { state, controller, execute } = fixture()
  state.onSnapshot = () => { state.binding = undefined }
  await assert.rejects(execute({ action: 'list' }), /未提供原生技能工具/)
  state.binding = { name: 'skill' }
  state.onSnapshot = () => { state.cwd = '/fixture/new-project' }
  await assert.rejects(execute({ action: 'list' }), /工作目录已改变/)
  state.onSnapshot = () => { throw new Error('private fixture pathname') }
  await assert.rejects(execute({ action: 'refresh' }), error => error.message.includes('目录暂时无法读取') && !error.message.includes('private'))
  state.onSnapshot = () => controller.abort()
  await assert.rejects(execute({ action: 'refresh' }), { name: 'AbortError' })
  const count = state.calls.length
  await assert.rejects(execute({ action: 'refresh' }), { name: 'AbortError' })
  assert.equal(state.calls.length, count)
})
