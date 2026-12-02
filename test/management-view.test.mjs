import assert from 'node:assert/strict'
import test from 'node:test'
import { managementSelection, mergeManagementViews, withManagementScope } from '../management-view.mjs'

const cwd = '/fixture'

function makeView(scoped, items, { complete = true, directories = [], warnings = [] } = {}) {
  return { ...scoped,
    entries: new Map(items.map(item => [item.id, { item }])), packageRemovals: new Map(),
    output: { items, directories, cwd, complete, warnings },
  }
}

test('all modes merge installed definitions and preserve scoped permissions and package membership', async () => {
  const scopes = { standard: {}, cordis: {}, pstack: {}, pending: {} }
  const opened = [], closed = []
  const presets = {
    async list() { return [
      { id: 'standard' }, { id: 'cordis', name: '创造模式' }, { id: 'pstack' }, { id: 'pending' },
      { id: 'broken', name: 'Broken mode', broken: 'broken plugin' }, { id: 'pstack' }, { id: '  ' }, { id: 'removed' },
    ] },
    async acquireScope(id) {
      opened.push(id)
      if (id === 'removed') throw Object.assign(new Error('no revision'), { code: 'agent-preset/not-found' })
      return { key: scopes[id], async [Symbol.asyncDispose]() { closed.push(id) } }
    },
  }
  const selection = await managementSelection(presets)
  const sample = { id: 'sample', name: 'sample', effective: true, enabled: true, canToggle: true, toggleReason: null,
    invocation: { modelInvocable: true, userInvocable: true } }
  const pkg = { id: 'pkg', name: 'pstack fixture', root: '/fixture/pkg', enabled: null, canToggle: false }
  const snapshot = await withManagementScope(selection, management => {
    assert.deepEqual(closed, [])
    const items = {
      standard: [sample],
      cordis: [{ ...sample, excluded: true, enabled: false, canToggle: false, toggleReason: 'Mode exclusion' }],
      pstack: [sample, { ...sample, id: 'different-origin', name: 'sample', effective: false, shadowedBy: 'sample', canToggle: false,
        invocation: { modelInvocable: false, userInvocable: false }, package: pkg, manualCommand: '/pstack sample', referencedBy: ['tool'] }],
      pending: [],
    }
    const views = management.scopes.map(scoped => makeView(scoped, items[scoped.mode.id], {
      complete: scoped.mode.id !== 'pending',
      directories: [{ id: 'dir', writable: scoped.mode.id === 'cordis' }],
      warnings: scoped.mode.id === 'pending' ? ['Incomplete scope'] : [],
    }))
    const merged = mergeManagementViews(views, management)
    assert.equal(merged.entries.get('sample').origin.scope, scopes.standard)
    assert.equal(merged.entries.get('different-origin').origin.scope, scopes.pstack)
    return merged.output
  })

  assert.deepEqual(opened, ['standard', 'cordis', 'pstack', 'pending', 'removed'])
  assert.deepEqual(closed, ['standard', 'cordis', 'pstack', 'pending'])
  assert.deepEqual(snapshot.mode, { id: null, source: 'all' })
  assert.deepEqual(snapshot.modes.map(mode => mode.id), closed)
  assert.equal(snapshot.complete, false)
  assert.deepEqual(snapshot.warnings, ['Incomplete scope', '模式「Broken mode」的技能目录暂时不可用。', '模式「removed」的技能目录暂时不可用。'])
  assert.deepEqual(snapshot.directories, [{ id: 'dir', writable: true }])
  assert.deepEqual(snapshot.items.map(item => item.id), ['sample', 'different-origin'])
  assert.equal(snapshot.items[0].enabled, true)
  assert.equal(snapshot.items[0].modeStates[1].excluded, true)
  assert.equal(snapshot.items[0].modeStates[1].name, '创造模式')
  assert.equal(snapshot.items[0].modeStates[1].toggleReason, 'Mode exclusion')
  assert.equal(snapshot.items[0].toggleReason, null)
  const modeStates = snapshot.items[1].modeStates
  assert.deepEqual(modeStates.map(state => [state.id, state.available]), [
    ['standard', false], ['cordis', false], ['pstack', true], ['pending', null],
  ])
  assert.equal(modeStates[2].manualCommand, '/pstack sample')
  assert.equal(modeStates[2].shadowedBy, 'sample')
  assert.deepEqual(modeStates[2].referencedBy, ['tool'])
  assert.deepEqual(snapshot.items[1].package.modeStates.map(state => state.available), [false, false, true, null])
})

test('explicit views acquire only the selected valid mode and release the scope on failure or cancellation', async () => {
  const key = {}, release = [], called = []
  const controller = new AbortController()
  let stale = false
  const presets = {
    async list() { return [{ id: 'standard' }, { id: 'cordis', name: '创造模式' }, { id: 'broken', broken: 'test' }] },
    async acquireScope(id) {
      called.push(id)
      if (stale) throw Object.assign(new Error('revision removed'), { code: 'agent-preset/invalid' })
      return { key, [Symbol.asyncDispose]() { release.push(id) } }
    },
  }
  for (const id of ['forged', 'broken']) await assert.rejects(managementSelection(presets, id), { code: 'PRESET_NOT_FOUND' })
  const chosen = await managementSelection(presets, 'cordis', controller.signal)
  await assert.rejects(withManagementScope(chosen, management => {
    assert.deepEqual(management.mode, { id: 'cordis', name: '创造模式', source: 'preset' })
    assert.deepEqual(management.modes.map(mode => mode.id), ['standard', 'cordis'])
    assert.deepEqual(management.scopes, [{ scope: key, mode: management.mode }])
    assert.deepEqual(management.warnings, [])
    throw new Error('scan failed')
  }), { message: 'scan failed' })
  stale = true
  await assert.rejects(withManagementScope(chosen, () => assert.fail('stale lease')), { code: 'PRESET_NOT_FOUND' })
  controller.abort()
  await assert.rejects(withManagementScope(chosen, () => assert.fail('cancelled lease')), { name: 'AbortError' })
  assert.deepEqual(called, ['cordis', 'cordis'])
  assert.deepEqual(release, ['cordis'])
})
