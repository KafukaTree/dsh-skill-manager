import assert from 'node:assert/strict'
import test from 'node:test'
import { modeChoices, scopeMenuEntries, workspaceChoices, workspaceProjection } from '../mode-view.mjs'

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

test('workspace paths distinguish duplicate titles and a workspace named like the global option', () => {
  const items = [
    { workspaceId: 'a', title: '代码', path: '/one' }, { workspaceId: 'b', title: '代码', path: '/two' },
    { workspaceId: 'c', title: '全局技能', path: '/three' },
  ]
  const choices = workspaceChoices(JSON.parse(workspaceProjection({ items })))
  assert.equal(choices.get(''), '全局技能')
  assert.equal(choices.get('a'), '代码 · /one')
  assert.equal(choices.get('b'), '代码 · /two')
  assert.equal(choices.get('c'), '全局技能 · /three')
})

test('filter offers the all-modes view and the host mode catalog', () => {
  const modes = [{ id: 'standard' }, { id: 'cordis' }, { id: 'pstack', name: 'pstack 主模式' }]
  assert.deepEqual([...modeChoices(modes, '')], [
    ['', '全部模式'], ['standard', '标准模式'], ['cordis', '创造模式'], ['pstack', 'pstack 主模式'],
  ])
  // A removed preset can still be displayed until the user returns to all modes.
  assert.deepEqual([...modeChoices([], 'cordis')], [['', '全部模式'], ['cordis', '创造模式']])
})

test('workspace menu starts with global skills and separates the registered workspaces', () => {
  const choices = workspaceChoices([{ id: 'a', name: '相同名称' }, { id: 'b', name: '相同名称' }])
  assert.deepEqual(scopeMenuEntries(choices, '', new Set(['', 'b', 'removed'])), [
    { action: '', label: '全局技能', checked: true },
    { action: 'a', label: '相同名称', checked: false, separatorBefore: true, projectSkills: false },
    { action: 'b', label: '相同名称', checked: false, projectSkills: true },
  ])
  assert.deepEqual(scopeMenuEntries(workspaceChoices([]), '', new Set()), [
    { action: '', label: '全局技能', checked: true },
  ])
})

test('project marks can appear and disappear independently of the selected workspace', () => {
  const choices = workspaceChoices([{ id: 'a', name: '项目 A' }, { id: 'b', name: '项目 B' }])
  for (const [ids, marks] of [[[], [false, false]], [['a', 'b'], [true, true]], [['b'], [false, true]]]) {
    const entries = scopeMenuEntries(choices, 'a', new Set(ids))
    assert.deepEqual(entries.map(entry => entry.checked), [false, true, false])
    assert.deepEqual(entries.slice(1).map(entry => entry.projectSkills), marks)
  }
  assert.deepEqual(scopeMenuEntries(modeChoices([{ id: 'cordis' }], 'cordis'), 'cordis'), [
    { action: '', label: '全部模式', checked: false },
    { action: 'cordis', label: '创造模式', checked: true },
  ])
})
