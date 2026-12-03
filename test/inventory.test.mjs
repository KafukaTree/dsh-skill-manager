import assert from 'node:assert/strict'
import test from 'node:test'
import { builtinPreview, indexInventory, inventoryResults, isProjectEntry } from '../inventory.mjs'
import { INVOCATION_FILTERS, matchesSkillState, modeName, skillState } from '../skill-state.mjs'

const bundle = { id: 'toolkit-1', name: 'local-tools', label: '本地工具包', description: '本地文档助手' }
const rows = [
  { id: 'a', name: 'organize', description: '整理索引', enabled: true, category: 'user', package: bundle, updatedAt: 10 },
  { id: 'b', name: 'review', description: '校对', enabled: false, invocation: { userInvocable: true }, category: 'user', package: bundle, updatedAt: 30 },
  { id: 'c', name: 'organize-extra', enabled: true, category: 'user', package: null, updatedAt: 20 },
]
const packages = indexInventory(rows)
const get = options => inventoryResults(rows, packages, options)

test('default sorting places enabled switches first and keeps the most recent change first within each state', () => {
  const items = [
    { name: 'Alpha', enabled: false, invocation: { userInvocable: true }, updatedAt: 50 },
    { name: 'Zulu', enabled: true, updatedAt: 10 },
    { name: 'Bravo', enabled: false, updatedAt: null },
    { name: 'Mike', enabled: true, updatedAt: 20 },
  ]
  const order = sort => inventoryResults(items, indexInventory(items), { sort }).cards.map(item => item.name)
  const az = ['Alpha', 'Bravo', 'Mike', 'Zulu']
  assert.deepEqual(order(), ['Mike', 'Zulu', 'Alpha', 'Bravo'])
  assert.deepEqual(order('az'), az)
  assert.deepEqual(order('za'), [...az].reverse())

  items[3] = { ...items[3], enabled: false, updatedAt: 100 }
  assert.deepEqual(order('updated'), ['Zulu', 'Mike', 'Alpha', 'Bravo'])
  assert.deepEqual(order('az'), az)
  assert.deepEqual(order('za'), [...az].reverse())
  items[0] = { ...items[0], enabled: true, updatedAt: 110 }
  assert.deepEqual(order(), ['Alpha', 'Zulu', 'Mike', 'Bravo'])
})

test('package cards sort by their own switch or their effective members when there is no package switch', () => {
  const member = (name, enabled, updatedAt, pkg, effective = true) => ({ name, enabled, updatedAt, effective, package: pkg })
  const closed = { id: 'closed', name: 'Closed', enabled: false }
  const open = { id: 'open', name: 'Open', enabled: true }
  const mixed = { id: 'mixed', name: 'Mixed' }
  const shadowed = { id: 'shadowed', name: 'Shadowed' }
  const items = [member('found1', true, 100, closed), member('found2', false, 20, open),
    member('found3', false, 30, mixed), member('other', true, 10, mixed), member('found4', true, 90, shadowed, false)]
  const order = sort => inventoryResults(items, indexInventory(items), { sort, query: 'found' }).cards.map(item => item.id)
  assert.deepEqual(order(), ['mixed', 'open', 'closed', 'shadowed'])
  assert.deepEqual(order('az'), ['closed', 'mixed', 'open', 'shadowed'])
  assert.deepEqual(order('za'), ['shadowed', 'open', 'mixed', 'closed'])
})

test('aggregate an unpacked toolkit by stable identity and leave independently installed skills visible', () => {
  assert.deepEqual(get().cards.map(card => card.id), [bundle.id, 'c'])
  assert.equal(get().cards[0].total, 2)
  assert.equal(get().skillCount, 3)
  assert.equal(get().packageCount, 1)
  const other = { ...rows[0], id: 'another-install', package: { ...bundle, id: 'toolkit-2' } }
  assert.equal(indexInventory([...rows, other]).size, 2)
})

test('member search, package names and invocation filters retain the original package card', () => {
  const [match] = get({ query: '校对', filter: 'canManual' }).cards
  assert.deepEqual([match.id, match.matched, match.total, match.initialQuery], [bundle.id, 1, 2, '校对'])
  assert.equal(get({ query: '校对', filter: 'canAuto' }).cards.length, 0)
  for (const term of ['本地工具包', 'LOCAL-TOOLS', '文档助手']) {
    const result = get({ query: term })
    assert.equal(result.cards.length, 1)
    assert.equal(result.cards[0].matched, 2)
    assert.equal(result.cards[0].initialQuery, '')
  }
})

test('identify project definitions by source and project packages by their matching members', () => {
  const personal = { id: 'personal', name: 'check', source: 'user-dsh', enabled: true }
  const local = { ...personal, id: 'project', source: 'project-dsh', enabled: false, invocation: { userInvocable: true } }
  const selected = [personal, local,
    { ...personal, id: 'global-tool', name: 'global-tool', package: bundle },
    { ...local, id: 'shared-tool', name: 'shared-tool', source: 'project-agents', package: bundle }]
  const index = indexInventory(selected)
  const projectCards = options => inventoryResults(selected, index, options).cards.filter(isProjectEntry).map(card => card.id)
  assert.deepEqual(projectCards({ filter: 'canAuto' }), [])
  assert.deepEqual(projectCards({ query: 'check' }), ['project'])
  assert.deepEqual(projectCards({ query: 'global-tool' }), [])
  assert.deepEqual(projectCards({ query: bundle.label }), [bundle.id])
  assert.deepEqual(projectCards({ query: 'shared-tool' }), [bundle.id])
  assert.deepEqual(new Set(projectCards({ filter: 'canManual' })), new Set(['project', bundle.id]))
})

test('home previews cap builtin cards and search includes every hidden builtin', () => {
  const entries = Array.from({ length: 8 }, (_, i) => ({ id: i }))
  for (let length = 0; length <= 6; length++) {
    const subset = entries.slice(0, length)
    assert.deepEqual(builtinPreview(subset, false), subset)
  }
  assert.deepEqual(builtinPreview(entries, false), entries.slice(0, 6))
  assert.deepEqual(builtinPreview(entries, true), entries)
})

test('invocation labels and filters distinguish public channels, documented references and unavailable definitions', () => {
  const manual = { name: 'review', invocation: { modelInvocable: false, userInvocable: true }, enabled: false, package: bundle }
  const model = { ...manual, invocation: { modelInvocable: true, userInvocable: false }, enabled: true }
  const both = { ...model, invocation: { modelInvocable: true, userInvocable: true } }
  const stopped = { ...manual, invocation: { modelInvocable: false, userInvocable: false } }
  const referencedBy = ['overview']
  const cases = [
    [manual, 'manual', ['canManual', 'manual']],
    [model, 'model', ['canAuto', 'model']],
    [both, 'both', ['canAuto', 'canManual', 'both']],
    [stopped, 'off', ['none']],
    [{ ...stopped, referencedBy }, 'off', ['none', 'package']],
    [{ ...manual, referencedBy }, 'manual', ['canManual', 'manual', 'package']],
    [{ ...both, referencedBy, effective: false, shadowedBy: 'winner' }, 'shadowed', ['none', 'package']],
    [{ ...both, referencedBy, excluded: true, effective: false }, 'excluded', ['none', 'package']],
    [{ ...both, referencedBy, package: { ...bundle, enabled: false } }, 'off', ['none', 'package']],
    [{ ...both, effective: false }, 'unavailable', ['none']],
    [{ ...both, invocationAvailable: false }, 'noTool', ['none']],
  ]
  const filters = ['canAuto', 'canManual', 'both', 'model', 'manual', 'none', 'package']
  assert.deepEqual(INVOCATION_FILTERS.map(option => option.label), ['全部', '自动', '手动'])
  for (const { hint } of INVOCATION_FILTERS) assert.match(hint, /^[^。！？\n]+。$/u)
  for (const [row, key, matches] of cases) {
    assert.equal(skillState(row).key, key)
    assert.deepEqual(filters.filter(filter => matchesSkillState(row, filter)), matches)
    assert.ok(matchesSkillState(row, 'all'))
    assert.equal(['both', 'model', 'manual', 'none'].filter(filter => matchesSkillState(row, filter)).length, 1)
  }
  assert.match(skillState(manual).detail, /Agent 不会自行加载.*在对话中输入 \/review/)
  assert.equal(skillState(model).detail, '任务需要时，Agent 可以自行加载这个技能。此技能未提供手动调用命令。')
  assert.match(skillState(both).detail, /Agent 可以自行加载.*也可以在对话中输入 \/review/)
  assert.doesNotMatch(skillState({ ...both, excluded: true }).detail, /\/review/)
  assert.deepEqual([both, manual, model, stopped].map(row => skillState(row).label), ['自动＋手动', '仅手动', '仅自动', '不可调用'])
  assert.deepEqual(skillState({ ...manual, referencedBy }).labels, ['仅手动', '包内引用'])
  const restricted = skillState({ ...model, excluded: true }, { id: 'cordis' })
  assert.equal(restricted.label, '模式限制')
  assert.match(restricted.detail, /创造模式.*review/)
  assert.equal(modeName({ id: 'cordis', name: '我的写作模式' }), '我的写作模式')
  assert.equal(modeName({ id: 'review-mode' }), 'review-mode')
})

test('mixed package cards retain original member status while the filter selects matching members', () => {
  const [a, b] = rows
  const mixed = [{ ...a, invocation: { modelInvocable: true, userInvocable: true } },
    { ...b, invocation: { modelInvocable: false, userInvocable: true } },
    { ...b, id: 'blocked', invocation: { modelInvocable: false, userInvocable: false }, excluded: true }]
  const index = indexInventory(mixed)
  const run = filter => inventoryResults(mixed, index, { filter }).cards
  const [automatic] = run('canAuto')
  assert.deepEqual([automatic.total, automatic.matched, automatic.initialFilter], [3, 1, 'canAuto'])
  assert.equal(skillState(automatic).key, 'mixed')
  const [manual] = run('canManual')
  assert.deepEqual([manual.matched, manual.initialFilter], [2, 'canManual'])
  assert.equal(run('manual')[0].matched, 1)
  assert.equal(run('both')[0].matched, 1)
  assert.equal(run('model').length, 0)
  assert.equal(run('none')[0].matched, 1)
  const disabled = { members: mixed, pkg: { enabled: false } }
  assert.equal(skillState(disabled).key, 'off')
  assert.equal(matchesSkillState(disabled, 'canManual'), false)
  assert.equal(matchesSkillState(disabled, 'canAuto'), false)
})

test('all modes show the available command and distinguish a package member from its bare-name winner', () => {
  const member = { id: 'member', name: 'arena', invocation: { modelInvocable: false, userInvocable: false } }
  const variant = { available: true, effective: false, shadowedBy: 'personal', invocation: member.invocation,
    id: 'pstack', manualCommand: '/pstack arena' }
  const row = { ...member, modeStates: [{ id: 'standard', available: false }, variant] }
  const all = skillState(row, { source: 'all', id: null })
  assert.equal(all.key, 'manual')
  assert.equal(all.model, false)
  assert.equal(all.user, true)
  assert.match(all.detail, /在pstack中.*同名技能.*\/pstack arena/)
  assert.doesNotMatch(all.detail, /输入 \/arena|在标准模式中/)
  assert.ok(matchesSkillState(row, 'canManual'))
  assert.equal(matchesSkillState(row, 'canAuto'), false)
  assert.ok(matchesSkillState(row, 'manual'))
  assert.ok(matchesSkillState(row, 'shadowed'))
  assert.equal(skillState({ ...member, invocation: { modelInvocable: false, userInvocable: true } }).detail,
    'Agent 不会自行加载这个技能。你可以在对话中输入 /arena 手动调用。')
})

test('the independent catalog separates modes with usable, restricted and unobserved definitions', () => {
  const row = { name: 'official-plugins', modeStates: [
    { id: 'standard', available: true, effective: true, invocation: { modelInvocable: true, userInvocable: false } },
    { id: 'cordis', available: true, effective: true, excluded: true, invocation: { modelInvocable: true, userInvocable: false } },
    { id: 'review', name: '评审模式', available: null },
  ] }
  assert.equal(skillState(row).key, 'model')
  assert.match(skillState(row).detail, /在标准模式中.*Agent 可以自行加载.*在创造模式中.*限制.*评审模式的目录尚未读全/)
  assert.ok(matchesSkillState(row, 'canAuto'))
  assert.ok(matchesSkillState(row, 'excluded'))
  const selected = skillState(row, { id: 'cordis', source: 'preset' })
  assert.equal(selected.key, 'excluded')
  assert.equal(selected.model, false)
})

test('separate mode permissions do not imply both channels are available together', () => {
  const row = { name: 'draft', modeStates: [
    { id: 'standard', available: true, effective: true, invocation: { modelInvocable: true, userInvocable: false } },
    { id: 'cordis', available: true, effective: true, invocation: { modelInvocable: false, userInvocable: true } },
  ] }
  assert.equal(skillState(row).label, '调用方式随模式变化')
  assert.ok(matchesSkillState(row, 'canAuto'))
  assert.ok(matchesSkillState(row, 'canManual'))
  assert.ok(matchesSkillState(row, 'model'))
  assert.ok(matchesSkillState(row, 'manual'))
  assert.equal(matchesSkillState(row, 'both'), false)
})
