import { controlIcon } from './control-icon.mjs'
import { modeName } from './skill-state.mjs'

// Main's workspace snapshot also changes when conversations move. Project
// only workspace identity and label so those updates leave the panel mounted.
export function workspaceProjection({ items }) {
  const workspaces = items.map(({ workspaceId, title, path }) => ({ id: workspaceId, name: title || path }))
  return JSON.stringify(workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)))
}

export function modeChoices(modes, selected) {
  const choices = new Map([['', '全部模式']])
  for (const mode of modes) choices.set(mode.id, modeName(mode))
  if (selected && !choices.has(selected)) choices.set(selected, modeName({ id: selected }))
  return choices
}

export function createScopeFilters(doc, { workspaceId, presetId, workspaces, onChange, menuTrigger, openMenu }) {
  const node = doc.createElement('div')
  node.className = 'sm-ui-scope-filters'
  let changing = false

  function field(text, key, selected, initialChoices, choose) {
    const label = doc.createElement('label')
    const trigger = doc.createElement('button')
    const value = doc.createElement('span')
    trigger.type = 'button'
    trigger.className = 'sm-ui-button sm-ui-scope-control'
    trigger.dataset.smFocus = key
    trigger.append(value, controlIcon('chevron-down', 13))
    label.append(text, trigger)
    node.append(label)

    let choices
    menuTrigger(trigger, text, first => {
      const entries = Array.from(choices, ([id, name]) => ({ action: id, label: name, checked: id === selected }))
      openMenu(trigger, 'scope', entries, id => choose(id, key), first)
    })
    function setChoices(next) {
      choices = next
      value.textContent = choices.get(selected) || selected
      trigger.title = `${text} · ${value.textContent}`
      trigger.setAttribute('aria-label', trigger.title)
      trigger.disabled = changing || choices.size < 2
    }
    setChoices(initialChoices)
    return { trigger, setChoices }
  }

  const workspaceChoices = new Map([['', '默认工作目录'], ...workspaces.map(({ id, name }) => [id, name])])
  const workspace = field('工作区', 'management-workspace', workspaceId, workspaceChoices,
    (id, focus) => selectScope({ workspaceId: id, presetId, focus }))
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
    setModes(modes) {
      if (modes === previousModes) return
      previousModes = modes
      mode.setChoices(modeChoices(modes, presetId))
    },
  }
}
