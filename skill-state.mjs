export const INVOCATION_FILTERS = [
  { value: 'all', label: '全部', hint: '显示当前范围内的所有技能。' },
  { value: 'canAuto', label: '自动', hint: 'Agent 可以按需调用这些技能。' },
  { value: 'canManual', label: '手动', hint: '你可以在对话中用斜杠命令调用这些技能。' },
]

const channels = { both: '自动＋手动', model: '仅自动', manual: '仅手动', none: '不可调用' }
export const SKILL_STATE_FILTERS = [
  ...INVOCATION_FILTERS,
  ...Object.entries(channels).map(([value, label]) => ({ value, label, group: 'channels' })),
  { value: 'package', label: '包内引用', group: 'reference' },
  { value: 'excluded', label: '模式限制', group: 'reason' },
  { value: 'noTool', label: '模式未提供入口', group: 'reason' },
  { value: 'shadowed', label: '同名技能优先', group: 'reason' },
  { value: 'unavailable', label: '定义未生效', group: 'reason' },
]

const presetNames = new Map([['standard', '标准模式'], ['cordis', '创造模式'], ['minimal', '极简模式'], ['ptc', 'PTC 模式']])

export function modeName(mode) {
  return mode?.name || presetNames.get(mode?.id) || mode?.id || ''
}

export function packageModes(pkg, mode) {
  if (mode?.source !== 'all' || !pkg?.modeStates?.length) return ''
  const names = pkg.modeStates.filter(state => state.available).map(modeName)
  return names.length ? `已注册模式：${names.join('、')}。` : ''
}

function groupMembers(entry) {
  return Array.isArray(entry) ? entry : entry?.members
}

export function skillState(entry, mode) {
  const members = groupMembers(entry)
  if (members) {
    const states = members.map(member => skillState(member, mode))
    const referenced = states.some(state => state.referenced)
    if (entry.pkg?.enabled === false) return {
      key: 'off', label: '技能包已停用', detail: '启用技能包后可恢复各成员的调用设置。', model: false, user: false, referenced,
    }
    const first = states[0]
    if (!first) return { key: 'unavailable', label: '没有可见成员', detail: '当前模式未列出此技能包的成员。', model: false, user: false, referenced }
    const same = states.every(state => state.key === first.key && state.label === first.label)
    const modelCount = states.filter(state => state.model).length
    const userCount = states.filter(state => state.user).length
    return {
      key: same ? first.key : 'mixed', label: same ? first.label : '成员调用方式不同',
      detail: `${members.length} 个成员中，Agent 可调用 ${modelCount} 个，可手动调用 ${userCount} 个。${packageModes(entry.pkg, mode)}`,
      model: modelCount > 0, user: userCount > 0, referenced,
    }
  }

  if (entry.modeStates?.length) {
    const selected = mode?.id && entry.modeStates.find(state => state.id === mode.id)
    if (selected?.available) return definitionState({ ...selected, name: entry.name }, mode)
    if (selected) return definitionState({ name: entry.name, effective: false }, mode)
    if (mode?.source === 'all' || (!mode && entry.modeStates.length > 1)) return acrossModes(entry)
  }
  return definitionState(entry, mode)
}

function definitionState(entry, mode) {
  const references = entry.referencedBy ?? []
  function state(key, label, reason, model = false, user = false) {
    const detail = references.length ? `${reason} 包内 ${references.join('、')} 的技能文档引用了此文件。` : reason
    return { key, label, detail, labels: references.length ? [label, '包内引用'] : [label], model, user, referenced: !!references.length }
  }
  const currentMode = modeName(mode) || '此模式'
  if (entry.excluded) return state('excluded', '模式限制', `${currentMode}的技能规则限制了 ${entry.name}。在此模式中，Agent 和手动命令都无法调用它。`)
  if (entry.invocationAvailable === false) return state('noTool', '模式未提供入口', `${currentMode}未提供技能调用工具，Agent 自动调用和对话中的手动命令均不可用。`)
  if (entry.packageEnabled === false || entry.package?.enabled === false) return state('off', '技能包已停用', '所属技能包已停用，Agent 和手动命令均无法调用此技能。启用技能包可恢复原有设置。')
  if (entry.manualCommand && (entry.shadowedBy || entry.effective === false)) {
    return state('manual', channels.manual, `Agent 按名称加载时会使用另一项同名技能。你可以在对话中输入 ${entry.manualCommand} 调用这个包的成员。`, false, true)
  }
  if (entry.shadowedBy) return state('shadowed', '同名技能优先', '按名称调用时会使用另一个来源的同名技能。')
  if (entry.effective === false) return state('unavailable', '定义未生效', '此来源的技能定义未在当前技能目录中生效。')

  // Older snapshots only exposed the Agent switch.
  const model = (entry.invocation?.modelInvocable ?? entry.enabled) === true
  const command = entry.manualCommand || (entry.invocation?.userInvocable === true && `/${entry.name}`)
  const user = Boolean(command)
  const key = model ? (user ? 'both' : 'model') : user ? 'manual' : 'off'
  const agentDetail = model ? '任务需要时，Agent 可以自行加载这个技能。' : 'Agent 不会自行加载这个技能。'
  const userDetail = user ? `你${model ? '也' : ''}可以在对话中输入 ${command} 手动调用。` : '此技能未提供手动调用命令。'
  return state(key, channels[key] || channels.none, agentDetail + userDetail, model, user)
}

function acrossModes(entry) {
  const groups = new Map()
  const absent = []
  const unknown = []
  const references = new Set()
  for (const variant of entry.modeStates) {
    const name = modeName(variant)
    if (variant.available == null) unknown.push(name)
    if (variant.available === false) absent.push(name)
    if (!variant.available) continue
    for (const from of variant.referencedBy ?? []) references.add(from)
    const state = definitionState({ ...variant, name: entry.name, referencedBy: [] })
    const group = groups.get(state.detail) ?? { state, names: [] }
    group.names.push(name)
    groups.set(state.detail, group)
  }
  const values = [...groups.values()]
  const model = values.some(({ state }) => state.model)
  const user = values.some(({ state }) => state.user)
  const bothTogether = values.some(({ state }) => state.model && state.user)
  const first = values[0]?.state
  const key = model && user ? (bothTogether ? 'both' : 'mixed') : model ? 'model' : user ? 'manual' : first?.key || 'unavailable'
  const sameLabel = first && values.every(({ state }) => state.label === first.label)
  const label = sameLabel ? first.label : key === 'mixed' ? '调用方式随模式变化' : channels[key] || channels.none
  const detail = values.map(({ names, state }) => `在${names.join('、')}中，${state.detail}`).join(' ')
  const notes = [detail]
  if (absent.length) notes.push(`${absent.join('、')}未注册此技能。`)
  if (unknown.length) notes.push(`${unknown.join('、')}的目录尚未读全。`)
  if (references.size) notes.push(`包内 ${[...references].join('、')} 的技能文档引用了此文件。`)
  return { key, label, detail: notes.filter(Boolean).join(' '), model, user,
    labels: references.size ? [label, '包内引用'] : [label], referenced: references.size > 0 }
}

export function matchesSkillState(entry, filter = 'all') {
  if (filter === 'all') return true
  const members = groupMembers(entry)
  if (members && entry.pkg?.enabled !== false) return members.some(member => matchesSkillState(member, filter))
  const state = skillState(entry)
  if (filter === 'canAuto') return state.model
  if (filter === 'canManual') return state.user
  if (filter === 'none') return !state.model && !state.user
  if (filter === 'package') return state.referenced
  if (entry.modeStates?.length && ['both', 'model', 'manual', 'excluded', 'noTool', 'shadowed', 'unavailable'].includes(filter)) {
    return entry.modeStates.some(variant => variant.available &&
      (filter === 'shadowed' && variant.shadowedBy || definitionState({ ...variant, name: entry.name }).key === filter))
  }
  return state.key === filter
}
