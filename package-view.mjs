import { controlIcon } from './control-icon.mjs'
import { skillAppearance } from './design.mjs'
import { createFileView } from './file-view.mjs'
import { isProjectEntry, sortInventory } from './inventory.mjs'
import { appendInvocationHint } from './invocation-hint.mjs'
import { matchesSkillState, packageModes, skillState, SKILL_STATE_FILTERS } from './skill-state.mjs'

let instance = 0

function normalize(value) {
  return String(value || '').normalize('NFKC').trim().toLocaleLowerCase()
}

function matchesMember(member, word) {
  return normalize(member.name).includes(word) || normalize(member.description).includes(word)
}

export function createPackageView(container, api, { back, openSkill, setEnabled, removePackage, renderMarkdown, menuTrigger, openMenu }) {
  const doc = container.ownerDocument
  const scroller = container.closest('.sm-ui-scroll') || container
  const prefix = `sm-package-${++instance}`

  function el(tag, className, text) {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text != null) node.textContent = text
    return node
  }

  function button(className, text, action) {
    const node = el('button', className, text)
    node.type = 'button'
    if (action) node.addEventListener('click', action)
    return node
  }

  function iconButton(label, icon, action) {
    const node = button('sm-ui-icon-button', '', action)
    node.setAttribute('aria-label', label)
    node.title = label
    node.append(controlIcon(icon, 14))
    return node
  }

  const root = el('article', 'sm-package')
  root.hidden = true
  const top = el('header', 'sm-pkg-top')
  top.setAttribute('data-window-drag', '')
  const backText = el('span', '', '返回技能列表')
  const goBack = button('sm-ui-back', '', back)
  goBack.append(controlIcon('arrow-left', 13), backText)
  const remove = button('sm-ui-button sm-ui-destructive sm-pkg-remove', '删除技能包…', () => removePackage?.(pkg))
  remove.setAttribute('aria-haspopup', 'dialog')
  top.append(goBack, remove)
  const tile = el('span', 'sm-ui-detail-tile sm-pkg-tile')
  tile.append(controlIcon('layers', 32))
  const title = el('h1', 'sm-ui-heading')
  title.id = `${prefix}-heading`
  title.tabIndex = -1
  root.setAttribute('aria-labelledby', title.id)
  const identity = el('code', 'sm-pkg-identity')
  const description = el('p', 'sm-pkg-description')
  const modes = el('p', 'sm-pkg-description')
  const removalReason = el('p', 'sm-pkg-description')
  const gate = el('section', 'sm-ui-detail-status sm-pkg-gate')
  const gateCopy = el('div', 'sm-ui-status-copy')
  const gateHeading = el('h2', '', '启用技能包')
  gateHeading.id = `${prefix}-gate`
  const gateHint = el('p', 'sm-ui-subtitle', '启用后按各技能原有设置调用。')
  gateHint.id = `${prefix}-gate-hint`
  const gateError = el('p', 'sm-pkg-gate-error')
  gateError.setAttribute('role', 'alert')
  const gateState = el('span', 'sm-ui-state-label')
  gateState.setAttribute('aria-hidden', 'true')
  const gateSwitch = button('sm-ui-detail-switch', '', toggleGate)
  gateSwitch.setAttribute('role', 'switch')
  gateSwitch.setAttribute('aria-labelledby', gateHeading.id)
  gateSwitch.setAttribute('aria-describedby', gateHint.id)
  gateSwitch.append(el('span'))
  gateCopy.append(gateHeading, gateHint, gateError)
  gate.append(gateCopy, gateState, gateSwitch)
  const tabsRow = el('div', 'sm-ui-tab-row sm-pkg-tabs')
  const tabs = el('div', 'sm-ui-tabs')
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', '技能包内容')
  tabsRow.append(tabs)

  function tabButton(key, text) {
    const node = button('sm-ui-tab', text, () => chooseTab(key))
    node.id = `${prefix}-${key}`
    node.setAttribute('role', 'tab')
    node.setAttribute('aria-controls', `${node.id}-panel`)
    tabs.append(node)
    return node
  }

  function tabPanel(tab) {
    const node = el('section', 'sm-pkg-panel')
    node.id = tab.getAttribute('aria-controls')
    node.setAttribute('role', 'tabpanel')
    node.setAttribute('aria-labelledby', tab.id)
    return node
  }

  const memberTab = tabButton('members', '包内技能')
  const total = el('span', 'sm-pkg-total')
  memberTab.append(total)
  const filesTab = tabButton('files', '文件')
  const memberPanel = tabPanel(memberTab)
  const filesPanel = tabPanel(filesTab)
  const filters = el('div', 'sm-pkg-filters')
  const searchBox = el('div', 'sm-ui-search')
  const search = el('input', 'sm-ui-search-input')
  search.type = 'search'
  search.autocomplete = 'off'
  search.placeholder = '搜索包内技能'
  search.setAttribute('aria-label', '搜索包内技能名称或描述')
  const clear = iconButton('清除包内搜索', 'x', clearSearch)
  searchBox.append(controlIcon('search', 16), search, clear)
  const filter = button('sm-ui-button sm-pkg-filter', '')
  const filterLabel = el('span')
  filter.append(filterLabel, controlIcon('chevron-down', 13))
  filter.dataset.smFocus = 'package-filter'
  menuTrigger(filter, '包内技能调用状态', showFilterMenu)
  filters.append(searchBox, filter)
  const memberNote = el('p', 'sm-pkg-note')
  memberNote.setAttribute('role', 'status')
  const memberList = el('ul', 'sm-pkg-list')
  memberList.id = `${prefix}-member-list`
  memberList.setAttribute('aria-label', '包内技能')
  search.setAttribute('aria-controls', memberList.id)
  memberPanel.append(filters, memberNote, memberList)

  root.append(top, tile, title, identity, description, modes, removalReason, gate, tabsRow, memberPanel, filesPanel)
  container.append(root)

  let pkg = null
  let members = []
  let mode = null
  let activeTab = 'members'
  let selectedFilter = 'all'
  let memberScroll = 0
  let resetFiles = false
  let disposed = false
  let lastMember = null
  const pendingGates = new Set()
  const memberRows = new Map()
  const files = createFileView(filesPanel, {
    entries: (path, offset) => api.packageEntries(pkg.id, path, offset),
    file: path => api.packageFile(pkg.id, path),
  }, { renderMarkdown })

  function renderGate() {
    gate.hidden = !pkg.canToggle || typeof setEnabled !== 'function'
    if (gate.hidden) return
    const busy = pendingGates.has(pkg.id)
    gateState.textContent = pkg.enabled ? '已启用' : '已停用'
    gateSwitch.dataset.smFocus = `package-gate-${pkg.id}`
    gateSwitch.setAttribute('aria-checked', String(!!pkg.enabled))
    gateSwitch.setAttribute('aria-disabled', String(busy))
    gateSwitch.setAttribute('aria-busy', String(busy))
  }

  async function toggleGate() {
    if (disposed || root.hidden || gate.hidden || pendingGates.has(pkg.id)) return
    const id = pkg.id
    pendingGates.add(id)
    gateError.textContent = ''
    renderGate()
    try {
      await setEnabled(id, !pkg.enabled)
    } catch (error) {
      if (!disposed && !root.hidden && pkg.id === id && !gate.hidden) {
        gateError.textContent = error?.message || String(error || '修改失败，请重试。')
      }
    } finally {
      pendingGates.delete(id)
      if (!disposed && !root.hidden && pkg.id === id) renderGate()
    }
  }

  function clearSearch() {
    search.value = ''
    renderMembers()
    search.focus()
  }

  function showFilterMenu(first) {
    const word = normalize(search.value)
    const matching = members.filter(member => matchesMember(member, word))
    const entries = []
    let previousGroup
    for (const { value, label, group } of SKILL_STATE_FILTERS) {
      const count = matching.filter(member => matchesSkillState(member, value)).length
      if (!count && value !== 'all') continue
      entries.push({ action: value, label: `${label}（${count}）`, checked: value === selectedFilter, separatorBefore: group !== previousGroup })
      previousGroup = group
    }
    openMenu(filter, 'filter', entries, value => {
      selectedFilter = value
      renderMembers()
    }, first)
  }

  search.addEventListener('input', renderMembers)
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && search.value && !event.isComposing) {
      event.preventDefault()
      clearSearch()
    }
  })

  function createMemberRow(id) {
    const row = el('li')
    const open = button('sm-pkg-row sm-pkg-member', '', () => {
      lastMember = id
      memberScroll = scroller.scrollTop
      openSkill(id)
    })
    open.dataset.smPackageMember = id
    const glyph = el('span', 'sm-pkg-member-icon')
    const copy = el('span', 'sm-pkg-copy')
    const name = el('span', 'sm-pkg-name')
    const desc = el('span', 'sm-pkg-desc')
    const state = el('span', 'sm-pkg-state')
    copy.append(name, desc)
    open.append(glyph, copy, state, rightArrow())
    row.append(open)
    const hint = appendInvocationHint(row, state, { open })
    return { row, open, glyph, name, desc, state, hint }
  }

  function rightArrow() {
    const arrow = controlIcon('arrow-left', 12)
    arrow.classList.add('sm-pkg-arrow')
    return arrow
  }

  function renderMembers() {
    const word = normalize(search.value)
    const visible = members.filter(member => matchesSkillState(member, selectedFilter) && matchesMember(member, word))
    const mixedSources = members.some(isProjectEntry) && members.some(member => !isProjectEntry(member))
    filterLabel.textContent = SKILL_STATE_FILTERS.find(({ value }) => value === selectedFilter).label
    filter.setAttribute('aria-label', `包内技能调用状态 · ${filterLabel.textContent}`)
    clear.hidden = !search.value
    const active = doc.activeElement
    const seen = new Set()
    let next = memberList.firstElementChild
    for (const member of visible) {
      let parts = memberRows.get(member.id)
      if (!parts) { parts = createMemberRow(member.id); memberRows.set(member.id, parts) }
      seen.add(member.id)
      if (parts.name.textContent !== member.name) {
        const look = skillAppearance(member.name)
        parts.glyph.style.color = look.color
        parts.glyph.replaceChildren(controlIcon(look.icon, 23))
        parts.name.textContent = member.name
      }
      const desc = member.description || ''
      if (parts.desc.textContent !== desc) parts.desc.textContent = desc
      parts.desc.hidden = !desc
      const state = skillState(member, mode)
      const labels = mixedSources && isProjectEntry(member) ? ['项目技能', ...state.labels].join(' · ') : state.labels.join(' · ')
      if (parts.state.textContent !== labels) parts.state.textContent = labels
      if (parts.hint.textContent !== state.detail) parts.hint.textContent = state.detail
      parts.row.dataset.state = state.key
      if (parts.row !== next) memberList.insertBefore(parts.row, next)
      next = parts.row.nextElementSibling
    }
    for (const [id, parts] of memberRows) {
      if (!seen.has(id)) { parts.row.remove(); memberRows.delete(id) }
    }
    if (active?.isConnected && memberList.contains(active) && doc.activeElement !== active) active.focus({ preventScroll: true })
    const message = visible.length ? (word || selectedFilter !== 'all' ? `找到 ${visible.length} 个技能` : '')
      : members.length ? '没有符合条件的包内技能。' : '此包中没有可见技能。'
    if (memberNote.textContent !== message) memberNote.textContent = message
    memberNote.hidden = !message
  }

  function paintTabs() {
    for (const [key, tab, panel] of [['members', memberTab, memberPanel], ['files', filesTab, filesPanel]]) {
      const selected = activeTab === key
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      panel.hidden = !selected
    }
  }

  function chooseTab(key) {
    if (key === activeTab) return
    if (activeTab === 'members') memberScroll = scroller.scrollTop
    else files.hide()
    activeTab = key
    paintTabs()
    if (key === 'files') showFiles()
    else scroller.scrollTop = memberScroll
  }

  function showFiles() {
    files.show({ id: pkg.id, root: pkg.root, reset: resetFiles })
    resetFiles = false
  }

  tabs.addEventListener('keydown', event => {
    let key
    if (event.key === 'Home') key = 'members'
    else if (event.key === 'End') key = 'files'
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') key = activeTab === 'members' ? 'files' : 'members'
    else return
    event.preventDefault()
    event.stopPropagation()
    chooseTab(key)
    const selected = key === 'members' ? memberTab : filesTab
    selected.focus({ preventScroll: true })
  })

  function hide() {
    if (root.hidden) return
    if (activeTab === 'members') memberScroll = scroller.scrollTop
    files.hide()
    root.hidden = true
  }

  function show(nextPackage, nextMembers, initialQuery = '', options = {}) {
    if (disposed) return
    const fresh = nextPackage.id !== pkg?.id || options.reset === true
    const entering = fresh || root.hidden || root.parentNode !== container
    if (fresh) files.hide()
    pkg = nextPackage
    members = sortInventory([...(nextMembers ?? [])], options.sort)
    mode = options.mode
    if (fresh) {
      gateError.textContent = ''
      activeTab = 'members'
      lastMember = null
      memberScroll = 0
      resetFiles = true
      const word = normalize(initialQuery)
      const packageMatch = [pkg.name, pkg.label].some(name => normalize(name).includes(word))
      search.value = word && !packageMatch && members.some(member => matchesMember(member, word)) ? initialQuery : ''
      selectedFilter = SKILL_STATE_FILTERS.some(({ value }) => value === options.filter) ? options.filter : 'all'
    }
    if (root.parentNode !== container) container.replaceChildren(root)
    root.hidden = false
    if (options.backLabel || fresh) backText.textContent = options.backLabel || '返回技能列表'
    const label = pkg.label || pkg.name || '技能包'
    if (title.textContent !== label) title.textContent = label
    identity.textContent = pkg.name !== label ? pkg.name || '' : ''
    identity.hidden = !identity.textContent
    description.textContent = pkg.description || ''
    description.hidden = !description.textContent
    modes.textContent = packageModes(pkg, mode)
    modes.hidden = !modes.textContent
    remove.dataset.smFocus = `remove-package-${pkg.id}`
    remove.hidden = !pkg.canRemove || !api.prepareRemoval || !removePackage
    removalReason.hidden = pkg.canRemove !== false
    removalReason.textContent = [pkg.removeReason, options.removalOrigin].filter(Boolean).join(' ')
    total.textContent = String(members.length)
    memberTab.setAttribute('aria-label', `包内技能（${members.length}）`)
    renderGate()
    renderMembers()
    if (entering) {
      paintTabs()
      if (activeTab === 'members') scroller.scrollTop = memberScroll
      if (options.focus !== false) (activeTab === 'members' && memberRows.get(lastMember)?.open || title).focus({ preventScroll: true })
    }
    if (activeTab === 'files') showFiles()
  }

  function dispose() {
    hide()
    disposed = true
    files.dispose()
    memberRows.clear()
    root.remove()
  }

  return { show, hide, dispose }
}
