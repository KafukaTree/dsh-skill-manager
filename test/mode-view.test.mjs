import assert from 'node:assert/strict'
import test from 'node:test'
import { modeChoices, workspaceProjection } from '../mode-view.mjs'

test('workspace choices are stable through conversation changes and registry ordering', () => {
  const workspace = { workspaceId: 'a', title: 'A', path: '/old', sessionIds: ['first'] }
  const other = { workspaceId: 'b', title: 'B', path: '/other', sessionIds: [] }
  const empty = workspaceProjection({ items: [] })
  const first = workspaceProjection({ items: [workspace, other] })
  const second = workspaceProjection({ items: [
    { ...other, sessionIds: ['first'] },
    { ...workspace, sessionIds: ['second'] },
  ] })
  assert.equal(empty, '[]')
  assert.equal(first, second)
  assert.deepEqual(JSON.parse(second), [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }])
})

test('filter offers the all-modes view and the host mode catalog', () => {
  const modes = [{ id: 'standard' }, { id: 'cordis' }, { id: 'pstack', name: 'pstack 主模式' }]
  assert.deepEqual([...modeChoices(modes, '')], [
    ['', '全部模式'], ['standard', '标准模式'], ['cordis', '创造模式'], ['pstack', 'pstack 主模式'],
  ])
  // A removed preset can still be displayed until the user returns to all modes.
  assert.deepEqual([...modeChoices([], 'cordis')], [['', '全部模式'], ['cordis', '创造模式']])
})
