import { controlIcon } from './control-icon.mjs'
import { modeName } from './skill-state.mjs'

// Main's workspace snapshot also changes when conversations move. Project
// only workspace identity and label so those updates leave the panel mounted.
export function workspaceProjection({ items }) {
  const labels = new Set(['全局技能'])
  const duplicates = new Set()
  for (const { title, path } of items) {
    const label = title || path
    if (labels.has(label)) duplicates.add(label)
    labels.add(label)
  }
  const workspaces = items.map(({ workspaceId, title, path }) => ({
    id: workspaceId, name: duplicates.has(title) && title !== path ? `${title} · ${path}` : title || path,
  }))
  return JSON.stringify(workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)))
}

export function modeChoices(modes, selected) {
  const choices = new Map([['', '全部模式']])
  for (const mode of modes) choices.set(mode.id, modeName(mode))
  if (selected && !choices.has(selected)) choices.set(selected, modeName({ id: selected }))
  return choices
}

export function workspaceChoices(workspaces) {
  return new Map([['', '全局技能'], ...workspaces.map(({ id, name }) => [id, name])])
}

export function scopeMenuEntries(choices, selected, workspacesWithSkills) {
  return Array.from(choices, ([id, label], index) => {
    const entry = { action: id, label, checked: id === selected }
    if (workspacesWithSkills && id) {
      if (index === 1) entry.separatorBefore = true
      entry.projectSkills = workspacesWithSkills.has(id)
    }
    return entry
  })
}

export function createScopeFilters(doc, { workspaceId, presetId, workspaces, onChange, menuTrigger, openMenu }) {
  const node = doc.createElement('div')
  node.className = 'sm-ui-scope-filters'
  let changing = false
  let workspacesWithSkills = new Set()

  function field(text, key, selected, initialChoices, choose, isWorkspace = false) {
    const label = doc.createElement('label')
    const trigger = doc.createElement('button')
    const value = doc.createElement('span')
    trigger.type = 'button'
    trigger.className = 'sm-ui-button sm-ui-scope-control'
    trigger.dataset.smFocus = key
    trigger.append(value, controlIcon('chevron-down', 13))
    label.append(text, trigger)
    node.append(label)

    let choices, updateOpenMenu
    const entries = () => scopeMenuEntries(choices, selected, isWorkspace ? workspacesWithSkills : undefined)
    menuTrigger(trigger, text, first => {
      updateOpenMenu = openMenu(trigger, 'scope', entries(), id => choose(id, key), first)
    })
    function setChoices(next) {
      choices = next
      value.textContent = choices.get(selected) || selected
      trigger.title = `${text} · ${value.textContent}`
      trigger.setAttribute('aria-label', trigger.title)
      trigger.disabled = changing || choices.size < 2
    }
    setChoices(initialChoices)
    return { trigger, setChoices, updateMenu: () => updateOpenMenu?.(entries()) }
  }

  const workspace = field('工作区', 'management-workspace', workspaceId, workspaceChoices(workspaces),
    (id, focus) => selectScope({ workspaceId: id, presetId, focus }), true)
  const mode = field('模式', 'management-mode', presetId, modeChoices([], presetId),
    (id, focus) => selectScope({ workspaceId, presetId: id, focus }))

  function selectScope(next) {
    if (changing || (next.workspaceId === workspaceId && next.presetId === presetId)) return
    changing = true
    node.setAttribute('aria-busy', 'true')
    workspace.trigger.disabled = mode.trigger.disabled = true
    onChange(next)
  }
  let previousModes
  return {
    node,
    showAllModes() { selectScope({ workspaceId, presetId: '', focus: 'management-mode' }) },
    setWorkspacesWithSkills(ids) {
      workspacesWithSkills = new Set(ids)
      workspace.updateMenu()
    },
    setModes(modes) {
      if (modes === previousModes) return
      previousModes = modes
      mode.setChoices(modeChoices(modes, presetId))
    },
  }
}
