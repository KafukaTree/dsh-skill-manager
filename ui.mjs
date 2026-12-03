import { designFragment, designMenus, designText, icon as penIcon, skillAppearance } from './design.mjs'
import { controlIcon as icon } from './control-icon.mjs'
import { openFlow, openRecoveryDialog, openRemovalDialog } from './dialogs.mjs'
import { builtinPreview, indexInventory, inventoryResults, isProjectEntry } from './inventory.mjs'
import { createPackageView } from './package-view.mjs'
import { createFileView } from './file-view.mjs'
import { INVOCATION_FILTERS, skillState } from './skill-state.mjs'
import { createScopeFilters } from './mode-view.mjs'
import { attachHeaderScroll } from './header-scroll.mjs'
import { appendInvocationHint, attachInvocationHints } from './invocation-hint.mjs'

const text = designText
const sortOptions = designMenus.sort.map(entry => entry.action === 'updated' ? { ...entry, label: '默认排序' } : entry)
const sourceNames = new Map(Object.entries({
  'project-dsh': '项目 DSH 目录',
  'project-agents': '项目共享目录',
  'user-dsh': 'DSH 个人目录',
  'user-agents': '个人共享目录',
  custom: '自定义目录', personal: 'DSH 个人目录', project: '项目目录', shared: '共享目录',
  bundled: '随包提供', preset: 'Agent 预设', runtime: '运行时提供',
}))
const categoryNames = new Map([
  ['builtin', '内置技能'], ['experimental', '实验性技能'], ['user', '用户技能'], ['provided', '插件与预设技能'],
])
const emptyModes = []
let mountCount = 0

function sourceName(source) {
  return sourceNames.get(source) || source || '未标注来源'
}

function canToggle(item) {
  return item.canToggle ?? (item.managed !== false)
}

function categoryOf(item) {
  if (categoryNames.has(item.category)) return item.category
  if (['project-dsh', 'project-agents', 'user-dsh', 'user-agents'].includes(item.source)) return 'user'
  if (item.source === 'custom' && item.directoryId) return 'user'
  return 'provided'
}

function errorText(error) {
  if (typeof error === 'string') return error
  return error?.message || '请求未完成，请重试。'
}

function hasSnapshot(value) {
  return Array.isArray(value?.items) && Array.isArray(value.directories)
}

function containingPath(item) {
  return item.directoryPath || item.path?.replace(/[/\\][^/\\]+$/, '') || ''
}

export function mountManager(container, api, renderMarkdown, management) {
  const doc = container.ownerDocument
  const win = doc.defaultView
  const prefix = `dsh-skill-manager-${++mountCount}`
  const scope = new AbortController()
  const rows = new Map()
  const packageRows = new Map()
  const pendingToggles = new Set()
  const notices = new Map()
  let snapshot = { items: [], directories: [] }
  let itemsById = new Map()
  let packagesById = new Map()
  let directoriesById = new Map()
  let projectSkills = []
  const duplicateNames = new Set()
  let hasLoaded = false
  let scanning = false
  let reading = false
  let readError = ''
  let route = 'list'
  let query = management?.preferences.query ?? ''
  let filter = INVOCATION_FILTERS.find(option => option.value === management?.preferences.filter)?.value ?? 'all'
  let sort = management?.preferences.sort ?? 'updated'
  let activeMenu = null
  let directoryDialog = null
  let removalDialog = null
  let flow = null
  let openingCreator = false
  let detailId = null
  let detail = null
  let detailError = ''
  let detailVersion = 0
  let detailTab = 'overview'
  let fileSelection = null
  let resourceReset = false
  let overviewScroll = 0
  let instructionScroll = 0
  let openChoices = null
  let pendingOpen = null
  let skillDocument = null
  let listScroll = 0
  let openPackageId = null
  let packageQuery = ''
  let packageFilter = 'all'
  let packageReset = false
  let packageFocus = false
  let moreScroll = 0
  let moreFocus = null
  let inMore = false
  let returnKey = ''
  let disposed = false
  let queue = Promise.resolve()
  let workspaceSkillsVersion = 0

  function el(tag, className, content) {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (content != null) node.textContent = content
    return node
  }

  function button(label, className, action, glyph, glyphSize = 16) {
    const node = el('button', className)
    node.type = 'button'
    if (glyph) node.append(icon(glyph, glyphSize))
    if (label) node.append(el('span', '', label))
    if (action) node.addEventListener('click', action)
    return node
  }

  function labelButton(node, label) {
    node.setAttribute('aria-label', label)
    node.title = label
    return node
  }

  function remember(node, key) {
    node.dataset.smFocus = key
    return node
  }

  function focusKey(key, fallback) {
    const target = Array.from(page.querySelectorAll('[data-sm-focus]')).find(node =>
      node.dataset.smFocus === key && !node.disabled && node.getClientRects().length)
    const next = target || fallback
    next?.focus({ preventScroll: true })
  }

  function navigationFocus() {
    if (route === 'list') return tabButtons.get(filter)
    if (route === 'builtin') return moreBack
    return route === 'package' ? packagePane.querySelector('button') : subPane.querySelector('[data-sm-focus="back"]')
  }

  const root = el('div', 'sm-design sm-manager')
  const scroller = el('div', 'sm-ui-scroll')
  const page = el('div', 'sm-ui-page')
  const listPane = el('section', 'sm-ui-library')
  const subPane = el('section', 'sm-ui-subpage')
  const detailSummary = el('div')
  const detailTabs = el('div', 'sm-ui-tab-row sm-pkg-tabs sm-ui-detail-tabs')
  const overviewPane = el('section')
  const overviewFacts = el('div')
  const detailFilesPane = el('section')
  overviewPane.append(overviewFacts)
  subPane.append(detailSummary, detailTabs, overviewPane, detailFilesPane)
  const packagePane = el('section', 'sm-ui-subpage sm-ui-package-page')
  const toastStack = el('div', 'sm-ui-toasts')
  subPane.hidden = true
  packagePane.hidden = true
  page.append(listPane, subPane, packagePane)
  scroller.append(page)
  root.append(scroller, toastStack)
  container.append(root)
  const dismissInvocationHint = attachInvocationHints(root, scope.signal)
  const packageView = createPackageView(packagePane, api, {
    renderMarkdown, menuTrigger, openMenu,
    back: () => navigate(inMore ? 'builtin' : 'list'),
    openSkill: id => showDetail(id),
    removePackage: pkg => startRemoval('package', pkg.id, `remove-package-${pkg.id}`),
    setEnabled: (id, enabled) => ordered(async () => {
      const pkg = packagesById.get(id)?.pkg
      if (!pkg?.canToggle) throw new Error('此技能包的启用状态由其来源管理。')
      if (pkg.enabled === enabled) return
      await reconcile(await api.setPackageEnabled(id, enabled))
      if (!disposed) notify(`已${enabled ? '启用' : '停用'}技能包 ${pkg.label || pkg.name}`, { key: `package-${id}` })
    }),
  })
  const detailFiles = createFileView(detailFilesPane, {
    entries: (path, offset) => api.skillEntries(detailId, path, offset),
    file: path => api.skillFile(detailId, path),
  }, { renderMarkdown })

  function dismissNotice(key) {
    const notice = notices.get(key)
    if (!notice) return
    const hadFocus = notice.node.contains(doc.activeElement)
    win.clearTimeout(notice.timer)
    notice.node.remove()
    notices.delete(key)
    if (hadFocus && !disposed) {
      let destination = notice.returnFocus
      if (notice.itemId) destination = route === 'detail' && detailId === notice.itemId ? 'detail-switch' : `switch-${notice.itemId}`
      focusKey(destination, navigationFocus())
    }
  }

  function notify(message, { key = Symbol(), error = false, undo, itemId, focusUndo = false } = {}) {
    if (disposed || !message) return
    dismissNotice(key)
    if (notices.size >= 3) dismissNotice(notices.keys().next().value)
    const node = el('div', `sm-ui-toast${error ? ' sm-ui-toast-error' : ''}`)
    node.setAttribute('role', error ? 'alert' : 'status')
    const glyph = el('span', 'sm-ui-notice-glyph')
    glyph.append(icon(error ? 'circle-alert' : 'circle-check', 17))
    node.append(glyph, el('span', 'sm-ui-notice-text', message))
    let undoButton
    if (undo) {
      undoButton = button(text('skv-358', '撤销'), 'sm-ui-text-action', () => {
        dismissNotice(key)
        undo()
      })
      if (focusUndo) undoButton.dataset.action = 'undo-removal'
      node.append(undoButton)
    } else if (error) {
      node.append(labelButton(button('', 'sm-ui-toast-close', () => dismissNotice(key), 'x'), '关闭提示'))
    }
    const notice = { node, timer: 0, itemId, returnFocus: doc.activeElement?.dataset.smFocus }
    const pause = () => win.clearTimeout(notice.timer)
    const resume = () => {
      pause()
      if (!node.matches(':hover, :focus-within')) {
        notice.timer = win.setTimeout(() => dismissNotice(key), undo || error ? 9000 : 5000)
      }
    }
    node.addEventListener('pointerenter', pause)
    node.addEventListener('pointerleave', resume)
    node.addEventListener('focusin', pause)
    node.addEventListener('focusout', () => queueMicrotask(() => { if (node.isConnected) resume() }))
    notices.set(key, notice)
    toastStack.append(node)
    if (focusUndo) undoButton?.focus({ preventScroll: true })
    resume()
  }

  function closeMenu(restoreFocus = false) {
    if (pendingOpen) {
      pendingOpen.abort()
      pendingOpen = null
      openWith.removeAttribute('aria-busy')
      openWith.title = openWith.getAttribute('aria-label')
    }
    if (!activeMenu) return
    const { node, anchor, events, observer } = activeMenu
    activeMenu = null
    events.abort()
    observer?.disconnect()
    node.remove()
    anchor.setAttribute('aria-expanded', 'false')
    anchor.removeAttribute('aria-controls')
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true })
  }

  function positionMenu() {
    if (!activeMenu) return
    const { node, anchor } = activeMenu
    const bounds = root.getBoundingClientRect()
    const rect = anchor.getBoundingClientRect()
    if (!anchor.isConnected || !rect.width || rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
      const keyboardInside = node.contains(doc.activeElement)
      closeMenu()
      if (keyboardInside) focusKey(anchor.dataset.smFocus, tabButtons.get(filter))
      return
    }
    const margin = 12
    const gap = 4
    const below = bounds.bottom - rect.bottom - gap - margin
    const above = rect.top - bounds.top - gap - margin
    const scopeMenu = node.classList.contains('sm-ui-menu-scope')
    const availableHeight = scopeMenu ? Math.max(above, below) : bounds.height - margin * 2
    node.style.maxHeight = `${Math.max(0, availableHeight)}px`
    const height = node.offsetHeight
    let top = rect.bottom - bounds.top + gap
    if (below < height) top = above >= height ? rect.top - bounds.top - gap - height : margin
    const preferredLeft = (scopeMenu ? rect.left : rect.right - node.offsetWidth) - bounds.left
    const left = Math.max(margin, Math.min(preferredLeft, bounds.width - node.offsetWidth - margin))
    node.style.left = `${left}px`
    node.style.top = `${top}px`
  }

  function openMenu(anchor, kind, entries, select, first = 'first') {
    dismissInvocationHint()
    if (activeMenu?.anchor === anchor) { closeMenu(true); return }
    closeMenu()
    const node = el('div', `sm-ui-menu sm-ui-menu-${kind}`)
    const events = new AbortController()
    const enabled = []
    const projectMarks = new Map()
    node.id = `${prefix}-menu`
    node.dataset.menuMaterial = 'translucent'
    node.setAttribute('role', 'menu')
    node.setAttribute('aria-label', anchor.getAttribute('aria-label') || anchor.textContent)
    function menuItem(entry) {
      if (entry.separatorBefore) {
        const separator = el('div', 'sm-ui-menu-divider')
        separator.setAttribute('role', 'separator')
        node.append(separator)
      }
      const choice = button('', 'sm-ui-menu-item', () => { closeMenu(true); select(entry.action) })
      choice.dataset.action = entry.action
      choice.tabIndex = -1
      if (kind === 'scope') choice.title = entry.label
      const checked = kind === 'sort' ? sort === entry.action : entry.checked
      choice.setAttribute('role', typeof checked === 'boolean' ? 'menuitemradio' : 'menuitem')
      if (entry.icon && kind !== 'sort') choice.append(icon(entry.icon, 14))
      const lines = el('span', 'sm-ui-menu-copy')
      lines.append(el('span', 'sm-ui-menu-label', entry.label))
      if (entry.description) lines.append(el('span', 'sm-ui-menu-description', entry.description))
      choice.append(lines)
      if (typeof entry.projectSkills === 'boolean') {
        const mark = el('span', 'sm-ui-menu-project-mark', '项目技能')
        mark.hidden = !entry.projectSkills
        projectMarks.set(entry.action, mark)
        choice.append(mark)
      }
      if (typeof checked === 'boolean') {
        choice.setAttribute('aria-checked', String(checked))
        if (checked) choice.append(icon('check', 14))
      }
      if (entry.disabled) {
        choice.disabled = true
        choice.title = entry.reason || '当前不可用'
      } else enabled.push(choice)
      node.append(choice)
    }
    entries.forEach(menuItem)
    root.append(node)
    anchor.setAttribute('aria-expanded', 'true')
    anchor.setAttribute('aria-controls', node.id)
    const observer = win.ResizeObserver ? new win.ResizeObserver(positionMenu) : null
    activeMenu = { node, anchor, events, observer }
    observer?.observe(root)
    observer?.observe(anchor)
    positionMenu()
    if (!activeMenu) return
    const selected = node.querySelector('[aria-checked="true"]:enabled')
    const initial = first === 'last' ? enabled.at(-1) : (selected || enabled[0])
    if (initial) {
      initial.setAttribute('data-dsh-automatic-focus', '')
      const clearAutomaticFocus = () => initial.removeAttribute('data-dsh-automatic-focus')
      initial.addEventListener('blur', clearAutomaticFocus, { once: true, signal: events.signal })
      initial.addEventListener('keydown', clearAutomaticFocus, { once: true, signal: events.signal })
      initial.focus({ preventScroll: true })
      if (first === 'last' || selected) initial.scrollIntoView({ block: 'nearest', container: 'nearest' })
    }
    const outside = event => {
      if (!node.contains(event.target) && !anchor.contains(event.target)) closeMenu()
    }
    doc.addEventListener('pointerdown', outside, { capture: true, signal: events.signal })
    doc.addEventListener('focusin', outside, { signal: events.signal })
    scroller.addEventListener('scroll', positionMenu, { passive: true, signal: events.signal })
    win.addEventListener('resize', positionMenu, { signal: events.signal })
    let searchPrefix = ''
    let lastTyped = 0
    node.addEventListener('keydown', event => {
      const index = enabled.indexOf(doc.activeElement)
      let next
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); return }
      if (event.key === 'Tab') { closeMenu(true); return }
      if (event.key === 'ArrowDown') next = (index + 1) % enabled.length
      if (event.key === 'ArrowUp') next = (index - 1 + enabled.length) % enabled.length
      if (event.key === 'Home') next = 0
      if (event.key === 'End') next = enabled.length - 1
      if (kind === 'scope' && event.key.length === 1 && event.key !== ' ' && !event.isComposing &&
          !event.ctrlKey && !event.metaKey && !event.altKey) {
        const letter = event.key.toLocaleLowerCase()
        searchPrefix = event.timeStamp - lastTyped < 650 && searchPrefix !== letter ? searchPrefix + letter : letter
        lastTyped = event.timeStamp
        const start = Math.max(0, searchPrefix.length === 1 ? index + 1 : index)
        const match = [...enabled.slice(start), ...enabled.slice(0, start)].find(item => item.title.toLocaleLowerCase().startsWith(searchPrefix))
        if (match) next = enabled.indexOf(match)
      }
      if (next !== undefined) { event.preventDefault(); enabled[next]?.focus() }
    })
    if (!projectMarks.size) return
    void refreshWorkspaceSkills()
    return updated => {
      if (activeMenu?.node !== node) return
      for (const { action, projectSkills } of updated) {
        const mark = projectMarks.get(action)
        if (mark) mark.hidden = !projectSkills
      }
      positionMenu()
    }
  }

  function menuTrigger(node, label, open) {
    labelButton(node, label)
    node.setAttribute('aria-haspopup', 'menu')
    node.setAttribute('aria-expanded', 'false')
    node.addEventListener('click', () => open('first'))
    node.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      open(event.key === 'ArrowUp' ? 'last' : 'first')
    })
  }

  // Host mutations supply whole snapshots. Queue reads and writes together so a slow
  // scan or an older mutation cannot replace the result of a later user action.
  function ordered(task) {
    const result = queue.then(() => { if (!disposed) return task() })
    queue = result.catch(() => {})
    return result
  }

  function adopt(value) {
    if (disposed) return
    if (!hasSnapshot(value)) throw new Error('技能管理器未收到有效的技能列表。')
    snapshot = value
    projectSkills = value.items.filter(isProjectEntry)
    if (management && Array.isArray(value.modes)) management.preferences.modes = value.modes
    itemsById = new Map(value.items.map(item => [item.id, item]))
    packagesById = indexInventory(value.items)
    directoriesById = new Map(value.directories.map(dir => [dir.id, dir]))
    duplicateNames.clear()
    const seen = new Set()
    for (const item of value.items) {
      if (seen.has(item.name)) duplicateNames.add(item.name)
      seen.add(item.name)
    }
    hasLoaded = true
    readError = ''
    for (const id of rows.keys()) if (!itemsById.has(id)) rows.delete(id)
    for (const id of packageRows.keys()) if (!packagesById.has(id)) packageRows.delete(id)
    renderCurrent()
  }

  async function reconcile(value) {
    if (disposed) return
    adopt(hasSnapshot(value) ? value : await api.list())
  }

  async function refreshWorkspaceSkills() {
    if (disposed || !management?.workspaces.length || !api.workspacesWithSkills) return
    const version = ++workspaceSkillsVersion
    try {
      const ids = await api.workspacesWithSkills()
      if (!disposed && version === workspaceSkillsVersion && Array.isArray(ids)) {
        const wasMarked = management.preferences.workspacesWithSkills?.includes(management.workspaceId) ?? false
        management.preferences.workspacesWithSkills = ids
        scopeFilters.setWorkspacesWithSkills(ids)
        if (management.presetId && route === 'list' && wasMarked !== ids.includes(management.workspaceId)) renderList()
      }
    } catch {
      // Keep the last known markers if the background inspection fails.
    }
  }

  async function removalWrite(write) {
    try {
      return await ordered(async () => {
        const result = await write()
        void refreshWorkspaceSkills()
        try { await reconcile(result.snapshot) } catch (error) { reportReadError(result.warning || error) }
        return result.receipt
      })
    } catch (error) {
      if (!disposed && ['CONNECTION_FAILED', 'RECOVERY_REQUIRED', 'SNAPSHOT_FAILED', 'TARGET_CHANGED', 'REMOVAL_NOT_ALLOWED'].includes(error?.code)) {
        void load()
        void refreshWorkspaceSkills()
      }
      throw error
    }
  }

  function startRemoval(kind, id, trigger) {
    if (disposed || removalDialog || !api.prepareRemoval) return
    const item = kind === 'package' ? packagesById.get(id)?.pkg : itemsById.get(id)
    if (!item?.canRemove) return
    closeMenu(true)
    removalDialog = openRemovalDialog(root, {
      kind, id,
      prepare: () => ordered(() => api.prepareRemoval(kind, id)),
      commit: token => removalWrite(() => api.commitRemoval(token)),
      onRemoved: receipt => {
        if (kind === 'skill' && route === 'detail' && detailId === id) navigate('list')
        else if (kind === 'package' && route === 'package' && openPackageId === id) navigate(inMore ? 'builtin' : 'list')
        if (route === 'list') focusKey(trigger, search)
        notify(`已删除 ${receipt.name}`, { key: `removal-${receipt.id}`, focusUndo: true,
          undo: receipt.canRestore ? () => void undoRemoval(receipt) : undefined })
        if (readError && route !== 'list') notify(readError, { key: 'refresh', error: true })
      },
      onClose: restoreFocus => {
        removalDialog = null
        if (restoreFocus && !disposed) focusKey(trigger, navigationFocus())
      },
    })
  }

  async function undoRemoval(receipt) {
    try {
      const restored = await removalWrite(() => api.restoreRemoval(receipt.id))
      if (!disposed) notify(`已恢复 ${restored.name}`, { key: 'recovery' })
    } catch (error) {
      notify(`${errorText(error)} 可在“已删除”中查看恢复状态。`, { key: 'recovery', error: true })
    }
  }

  function showRecovery() {
    if (disposed || removalDialog || !api.listRemovals) return
    closeMenu(true)
    removalDialog = openRecoveryDialog(root, {
      list: () => ordered(() => api.listRemovals()),
      restore: id => removalWrite(() => api.restoreRemoval(id)),
      onRestored: id => dismissNotice(`removal-${id}`),
      onClose: restoreFocus => {
        removalDialog = null
        if (restoreFocus && !disposed) focusKey('removed-skills', navigationFocus())
      },
    })
  }

  function reportReadError(error) {
    if (disposed) return
    readError = errorText(error)
    renderCurrent()
  }

  async function load(scan = false) {
    if ((scan && scanning) || (!scan && reading)) return
    if (scan) scanning = true
    else reading = true
    renderCurrent()
    try {
      await ordered(async () => {
        await reconcile(scan ? await api.refresh() : await api.list())
        if (scan) {
          const message = snapshot.complete === false
            ? `已读取 ${snapshot.items.length} 个技能，部分目录仍需重试`
            : `刷新完成，找到 ${snapshot.items.length} 个技能`
          notify(message, { key: 'refresh' })
        }
      })
    } catch (error) { reportReadError(error) }
    finally {
      if (scan) {
        scanning = false
        void refreshWorkspaceSkills()
      } else reading = false
      if (!disposed) renderCurrent()
    }
  }

  async function imported(message) {
    if (disposed) return
    void refreshWorkspaceSkills()
    try { await ordered(async () => adopt(await api.list())) }
    catch (error) { reportReadError(error) }
    notify(message, { key: 'import' })
  }

  async function openCreatorDraft() {
    if (openingCreator || disposed) return
    openingCreator = true
    dismissNotice('create-draft')
    try { await api.openCreatorDraft() }
    catch (error) {
      if (error?.name !== 'AbortError') notify(`未能打开技能创建会话。${errorText(error)}`, { key: 'create-draft', error: true })
    }
    finally { openingCreator = false }
  }

  function startFlow(kind) {
    closeMenu(true)
    flow?.cleanup()
    if (kind === 'agent') { void openCreatorDraft(); return }
    try { flow = openFlow(root, api, { kind, hasWorkspace: !management || Boolean(management.workspaceId) }, imported) }
    catch (error) { notify(errorText(error), { error: true }) }
  }

  async function toggle(id, enabled, undoing = false) {
    const original = itemsById.get(id)
    if (!original || !canToggle(original) || pendingToggles.has(id)) return
    const key = `toggle-${id}`
    if (original.enabled === enabled) { dismissNotice(key); return }
    pendingToggles.add(id)
    renderCurrent()
    try {
      await ordered(async () => {
        const current = itemsById.get(id)
        if (!current || !canToggle(current)) throw new Error('技能已变更，请刷新后重试。')
        if (current.enabled === enabled) { dismissNotice(key); return }
        const result = await api.setEnabled(id, enabled)
        await reconcile(result)
        const updated = itemsById.get(id)
        if (!updated || updated.enabled !== enabled) throw new Error('技能状态已变更，请刷新后核对。')
        notify(`${undoing ? '已撤销操作，' : ''}${updated.name} 的 Agent 自动调用设置已${enabled ? '开启' : '关闭'}`, {
          key, itemId: id, undo: undoing ? undefined : () => toggle(id, !enabled, true),
        })
      })
    } catch (error) { notify(errorText(error), { key, error: true, itemId: id }) }
    finally {
      pendingToggles.delete(id)
      if (!disposed) renderCurrent()
    }
  }

  const header = designFragment('header')
  header.setAttribute('data-window-drag', '')
  const part = (parent, name) => parent.querySelector(`[data-part="${name}"]`)
  const scopeCaption = part(header, 'description')
  scopeCaption.textContent = '管理技能来源和 Agent 自动调用设置。各模式的调用方式见技能详情。'
  const directoryButton = remember(part(header, 'directories'), 'directories')
  const refreshButton = remember(part(header, 'refresh'), 'refresh')
  const addButton = remember(part(header, 'add'), 'add')
  const addMenuButton = remember(part(header, 'add-menu'), 'add-menu')
  const refreshLabel = part(header, 'refresh-label')
  const idleRefreshLabel = refreshLabel.textContent
  const addLabel = part(header, 'add-label').textContent
  labelButton(directoryButton, part(header, 'directories-label').textContent)
  labelButton(refreshButton, idleRefreshLabel)
  labelButton(addButton, addLabel)
  const split = part(header, 'split')
  split.setAttribute('role', 'group')
  split.setAttribute('aria-label', addLabel)
  for (const slot of header.querySelectorAll('[data-pen-icon]')) {
    slot.replaceChildren(icon(slot.dataset.penIcon, Number(slot.dataset.size)))
  }
  directoryButton.addEventListener('click', () => navigate('directories', 'directories'))
  refreshButton.addEventListener('click', () => load(true))
  addButton.addEventListener('click', () => startFlow('local'))
  menuTrigger(addMenuButton, '选择添加技能的方式', first => openMenu(addMenuButton, 'add', designMenus.add, startFlow, first))

  const tabs = el('div', 'sm-ui-tabs')
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', '技能调用方式')
  const tabRow = el('div', 'sm-ui-tab-row')
  tabRow.append(tabs)
  header.append(tabRow)
  function setFilter(next, focus = false) {
    filter = next
    renderList()
    if (focus) tabButtons.get(next).focus()
  }
  const tabButtons = new Map(INVOCATION_FILTERS.map(({ value, label, hint }, i) => {
    const tab = button(label, 'sm-ui-tab', () => setFilter(value))
    tab.id = `${prefix}-tab-${value}`
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', `${prefix}-results`)
    appendInvocationHint(root, tab).textContent = hint
    tab.addEventListener('keydown', event => {
      const count = INVOCATION_FILTERS.length
      const next = { ArrowLeft: (i - 1 + count) % count, ArrowRight: (i + 1) % count, Home: 0, End: count - 1 }[event.key]
      if (next !== undefined) { event.preventDefault(); event.stopPropagation(); setFilter(INVOCATION_FILTERS[next].value, true) }
    })
    tabs.append(tab)
    return [value, tab]
  }))
  const searchBox = el('div', 'sm-ui-search')
  const search = remember(el('input', 'sm-ui-search-input'), 'search')
  search.type = 'search'
  search.placeholder = '搜索技能包、技能名称或描述'
  search.setAttribute('aria-label', search.placeholder)
  search.setAttribute('aria-controls', `${prefix}-results`)
  search.autocomplete = 'off'
  search.spellcheck = false
  search.value = query
  search.addEventListener('input', () => { query = search.value; renderList() })
  const clearSearch = () => { search.value = ''; query = ''; renderList(); search.focus() }
  const clearButton = labelButton(button('', 'sm-ui-icon-button', clearSearch, 'x'), '清除搜索')
  searchBox.append(icon('search', 17), search, clearButton)
  searchBox.addEventListener('click', event => { if (!clearButton.contains(event.target)) search.focus() })

  const results = el('div', 'sm-ui-results')
  results.id = `${prefix}-results`
  results.setAttribute('role', 'tabpanel')
  const summary = el('div', 'sm-ui-summary')
  const listTitle = el('h2', 'sm-ui-list-title')
  const count = el('span', 'sm-ui-count')
  const progress = el('span', 'sm-ui-scan-status')
  progress.setAttribute('role', 'status')
  const sortButton = remember(button('', 'sm-ui-sort'), 'sort')
  menuTrigger(sortButton, '排序方式', first => openMenu(sortButton, 'sort', sortOptions, value => {
    sort = value
    renderList()
  }, first))
  const sortLabel = el('span')
  sortButton.append(sortLabel, icon('chevron-down', 13))
  const recoveryButton = remember(button('已删除', 'sm-ui-text-action sm-ui-recovery', showRecovery), 'removed-skills')
  recoveryButton.setAttribute('aria-haspopup', 'dialog')
  recoveryButton.hidden = typeof api.listRemovals !== 'function'
  summary.append(listTitle, count, progress, sortButton, recoveryButton)
  const listStatus = el('div', 'sm-ui-list-status')
  const list = el('div', 'sm-ui-library-groups')
  const groups = new Map()
  const groupNames = management?.workspaceId ? new Map([['project', '项目技能'], ...categoryNames]) : categoryNames
  function listGroup(entry) {
    return management?.workspaceId && isProjectEntry(entry) ? 'project' : categoryOf(entry)
  }
  for (const [category, name] of groupNames) {
    const section = el('section', 'sm-ui-skill-group')
    const head = el('div', 'sm-ui-group-head')
    const title = el('h3', 'sm-ui-group-title', name)
    const quantity = el('span', 'sm-ui-count')
    const entries = el('div', 'sm-ui-rows')
    title.id = `${prefix}-group-${category}`
    section.setAttribute('aria-labelledby', title.id)
    section.dataset.category = category
    section.hidden = true
    entries.setAttribute('role', 'list')
    entries.setAttribute('aria-labelledby', title.id)
    head.append(title, quantity)
    let more
    if (category === 'builtin') {
      more = remember(button('更多', 'sm-ui-group-more', () => navigate('builtin', 'more-builtin')), 'more-builtin')
      more.setAttribute('aria-label', '查看更多内置技能')
      more.append(icon('chevron-right', 14))
      more.hidden = true
      head.append(more)
    }
    section.append(head, entries)
    list.append(section)
    groups.set(category, { section, quantity, entries, more })
  }
  const empty = el('div', 'sm-ui-empty')
  const projectHint = el('div', 'sm-ui-project-filter-hint')
  projectHint.hidden = true
  const projectHintText = el('span')
  const revealProject = button('', 'sm-ui-text-action', () => {
    if (!projectSkills.length) return scopeFilters.showAllModes()
    query = ''
    search.value = ''
    setFilter('all', true)
  })
  projectHint.append(projectHintText, revealProject)
  results.append(summary, listStatus, projectHint, list, empty)
  const scopeFilters = management && createScopeFilters(doc, {
    ...management,
    menuTrigger, openMenu,
    onChange(next) {
      // Keep the next inventory read behind writes from the outgoing view.
      void ordered(() => management.onChange(next))
    },
  })
  listPane.append(header)
  if (scopeFilters) {
    scopeFilters.setWorkspacesWithSkills(management.preferences.workspacesWithSkills ?? [])
    listPane.append(scopeFilters.node)
  }
  listPane.append(searchBox, results)
  const morePane = el('section', 'sm-ui-subpage sm-ui-more-page')
  const moreHeader = el('header', 'sm-ui-more-head')
  moreHeader.setAttribute('data-window-drag', '')
  const moreBack = remember(button('', 'sm-ui-group-back', () => navigate('list'), 'arrow-left'), 'more-back')
  labelButton(moreBack, '返回技能列表')
  moreHeader.append(moreBack)
  const moreHeading = addHeading(moreHeader, '内置技能')
  moreHeading.id = `${prefix}-builtin-heading`
  const moreRows = el('div', 'sm-ui-rows')
  moreRows.setAttribute('role', 'list')
  moreRows.setAttribute('aria-labelledby', moreHeading.id)
  const moreEmpty = el('p', 'sm-ui-subtitle', '此视图没有内置技能。')
  morePane.append(moreHeader, moreRows, moreEmpty)
  morePane.hidden = true
  page.append(morePane)

  function applySwitch(control, item, name = item.name) {
    const busy = pendingToggles.has(item.id)
    control.setAttribute('role', 'switch')
    control.setAttribute('aria-checked', String(!!item.enabled))
    control.setAttribute('aria-label', `设置 ${name} 的 Agent 自动调用`)
    control.disabled = !canToggle(item)
    // Keep keyboard focus on an in-flight switch while suppressing repeated writes.
    control.setAttribute('aria-disabled', String(control.disabled || busy))
    control.setAttribute('aria-busy', String(busy))
  }

  function originLabel(item) {
    if (item.package?.label) return item.package.label
    if (item.category === 'builtin' && item.source === 'custom') return 'DSH 预设'
    return directoriesById.get(item.directoryId)?.label || (item.source === 'bundled' && item.provider) || sourceName(item.source || item.provider)
  }

  function removalOrigin(item) {
    if (categoryOf(item) === 'builtin') return '由 DSH 随应用提供，调用设置由 Agent 预设或提供方管理。'
    if (item.source === 'preset') return '请在 Agent 预设中管理此来源。'
    if (item.source === 'bundled') return '请在提供方的插件设置中管理。'
    if (categoryOf(item) === 'provided' || categoryOf(item) === 'experimental') return '请在提供方的插件设置或 Agent 预设中管理。'
    return '请在来源目录中管理文件。'
  }

  function skillRow(item) {
    let view = rows.get(item.id)
    if (!view) {
      const row = designFragment('row')
      const open = remember(part(row, 'open'), `open-${item.id}`)
      const more = remember(part(row, 'more'), `more-${item.id}`)
      const control = remember(part(row, 'switch'), `switch-${item.id}`)
      const fixed = el('label', 'sm-ui-state-label sm-ui-fixed-state')
      open.id = `${prefix}-open-${item.id}`
      fixed.htmlFor = open.id
      row.classList.add('sm-ui-skill-row')
      row.insertBefore(fixed, control)
      const hint = appendInvocationHint(row, fixed, { open, control })
      const moreIcon = more.querySelector('[data-pen-icon]')
      moreIcon.replaceChildren(icon(moreIcon.dataset.penIcon, 16))
      row.setAttribute('role', 'listitem')
      open.addEventListener('click', () => showDetail(item.id, open.dataset.smFocus))
      control.addEventListener('click', () => {
        const current = itemsById.get(item.id)
        if (current) void toggle(item.id, !current.enabled)
      })
      menuTrigger(more, `更多操作 · ${item.name}`, first => {
        const current = itemsById.get(item.id)
        if (!current) return
        const entries = [designMenus.row.find(entry => entry.action === 'detail')]
        if (current.path && api.skillFile) entries.push({ action: 'entry', label: '在 DSH 中查看文件', icon: 'file-text' })
        if (current.canRemove && api.prepareRemoval) entries.push({ action: 'remove', label: '删除技能…', separatorBefore: true })
        openMenu(more, 'row', entries, action => {
          if (action === 'remove') startRemoval('skill', current.id, more.dataset.smFocus)
          else showDetail(item.id, more.dataset.smFocus, action)
        }, first)
      })
      view = { row, open, more, control, fixed, hint, title: part(row, 'title'), description: part(row, 'description'), glyph: part(row, 'glyph'), tile: part(row, 'tile') }
      rows.set(item.id, view)
    }
    const origin = duplicateNames.has(item.name) ? originLabel(item) : ''
    const qualifier = origin && (item.effective ? `${origin} · 优先` : origin)
    const accessibleName = qualifier ? `${item.name} · ${qualifier}${item.path ? ` · ${item.path}` : ''}` : item.name
    if (view.name !== item.name) {
      const appearance = skillAppearance(item.name)
      view.name = item.name
      view.tile.style.color = appearance.color
      view.glyph.replaceChildren(penIcon(appearance.icon, 25))
    }
    if (view.accessibleName !== accessibleName) {
      view.accessibleName = accessibleName
      view.title.textContent = item.name
      if (qualifier) view.title.append(el('span', 'sm-ui-row-source', qualifier))
      view.open.setAttribute('aria-label', `查看 ${accessibleName} 的详情`)
      labelButton(view.more, `更多操作 · ${accessibleName}`)
    }
    const description = item.description || ''
    if (view.description.textContent !== description) view.description.textContent = description
    // An overridden file still has an editable preference in its own detail view.
    const toggleable = canToggle(item) && item.effective !== false
    const state = skillState(item, snapshot.mode)
    view.control.hidden = !toggleable
    view.fixed.textContent = state.labels.join('\n')
    view.open.title = qualifier ? [accessibleName, description].filter(Boolean).join('\n') : description || item.name
    if (view.hint.textContent !== state.detail) view.hint.textContent = state.detail
    if (toggleable) applySwitch(view.control, item, accessibleName)
    return view.row
  }

  function packageRow(card) {
    let view = packageRows.get(card.id)
    if (!view) {
      const row = designFragment('row')
      row.classList.add('sm-ui-package-card')
      row.setAttribute('role', 'listitem')
      part(row, 'switch').remove()
      part(row, 'more').remove()
      const open = remember(part(row, 'open'), `package-${card.id}`)
      const title = part(row, 'title')
      const titleText = el('span')
      title.replaceChildren(titleText, el('span', 'sm-ui-package-kind', '技能包'))
      part(row, 'glyph').replaceChildren(icon('layers', 28))
      const number = el('span', 'sm-ui-state-label')
      const trail = el('span', 'sm-ui-package-trail')
      trail.append(number, icon('chevron-right', 14))
      trail.setAttribute('aria-hidden', 'true')
      open.append(trail)
      view = { row, open, titleText, number, description: part(row, 'description'), card }
      open.addEventListener('click', () => {
        openPackageId = view.card.id
        packageQuery = view.card.initialQuery
        packageFilter = view.card.initialFilter
        packageReset = true
        navigate('package', open.dataset.smFocus)
      })
      packageRows.set(card.id, view)
    }
    view.card = card
    view.titleText.textContent = card.name
    view.description.textContent = card.pkg.description || card.pkg.name
    const total = `${card.total} 个技能`
    view.number.textContent = card.matched < card.total ? `${card.matched} / ${total}` : total
    const countLabel = card.matched < card.total ? `匹配 ${card.matched} 个，共 ${total}` : total
    const state = skillState(card, snapshot.mode)
    view.open.setAttribute('aria-label', `打开技能包 ${card.name}，${countLabel}，${state.label}`)
    view.open.title = `${card.name} · ${state.label}。${state.detail}`
    return view.row
  }

  function updateProjectHint(hasMatches) {
    projectHint.hidden = true
    if (!management?.workspaceId || !hasLoaded || readError || hasMatches) return
    if (projectSkills.length) {
      const keyword = query.trim()
      if (!keyword && filter === 'all') return
      let message = '当前筛选未匹配到项目技能。'
      if (!keyword && projectSkills.length === 1) {
        const [skill] = projectSkills
        message = `项目技能 ${skill.name} · ${skillState(skill, snapshot.mode).label}`
      }
      projectHintText.textContent = message
      revealProject.textContent = '查看项目技能'
    } else {
      if (!management.presetId || snapshot.complete === false || !management.preferences.workspacesWithSkills?.includes(management.workspaceId)) return
      projectHintText.textContent = '当前模式未列出项目技能。'
      revealProject.textContent = '查看全部模式'
    }
    projectHint.hidden = false
  }

  function updateRows(items) {
    const focused = list.contains(doc.activeElement) ? doc.activeElement : null
    const buckets = Map.groupBy(items, listGroup)
    updateProjectHint(buckets.has('project'))
    for (const [category, { section, quantity, entries, more }] of groups) {
      const groupItems = buckets.get(category) || []
      const shown = more ? builtinPreview(groupItems, !!query.trim()) : groupItems
      section.hidden = !groupItems.length
      quantity.textContent = String(groupItems.length)
      quantity.setAttribute('aria-label', `${groupItems.length} 项`)
      if (more) more.hidden = shown.length === groupItems.length
      updateEntries(entries, shown)
    }
    if (focused && route === 'list' && !focused.getClientRects().length) tabButtons.get(filter).focus({ preventScroll: true })
    else if (focused?.isConnected && doc.activeElement === doc.body) focused.focus({ preventScroll: true })
    if (activeMenu) positionMenu()
  }

  function updateEntries(entries, items) {
    let next = entries.firstElementChild
    for (const item of items) {
      const row = item.kind === 'package' ? packageRow(item) : skillRow(item)
      if (row !== next) entries.insertBefore(row, next)
      next = row.nextElementSibling
    }
    while (next) {
      const following = next.nextElementSibling
      next.remove()
      next = following
    }
  }

  function renderMore() {
    const { cards } = inventoryResults(snapshot.items, packagesById, { filter, sort })
    const builtin = cards.filter(card => listGroup(card) === 'builtin')
    moreHeading.textContent = filter === 'all' ? '内置技能' : `可${tabButtons.get(filter).textContent}调用的内置技能`
    updateEntries(moreRows, builtin)
    moreEmpty.hidden = builtin.length > 0
    morePane.setAttribute('aria-busy', String(reading || scanning))
    if (activeMenu) positionMenu()
  }

  function renderEmpty(keyword) {
    let heading, hint, action
    if (keyword) {
      heading = `没有找到与“${query.trim()}”匹配的技能`
      hint = filter === 'all' ? text('skv-226', '试试其他关键词，或清除搜索查看全部技能。') : '试试其他关键词，或清除搜索查看当前筛选下的技能。'
      action = button('清除搜索', 'sm-ui-button', clearSearch)
    } else if (filter !== 'all' && snapshot.items.length) {
      heading = `没有可${tabButtons.get(filter).textContent}调用的技能`
      hint = '切换筛选条件查看其他技能。'
      action = button('查看全部', 'sm-ui-button', () => setFilter('all', true))
    } else {
      heading = text('skv-248', '还没有本地技能')
      hint = text('skv-249', '导入已有技能，或让 Agent 帮你创建第一个技能。')
      action = button(text('sm-r5-2', '添加技能'), 'sm-ui-button sm-ui-primary')
      menuTrigger(action, '添加技能', first => openMenu(action, 'add', designMenus.add, startFlow, first))
    }
    remember(action, 'empty-action')
    const art = designFragment(keyword ? 'emptySearch' : 'emptyLibrary')
    empty.replaceChildren(art, el('h3', '', heading), el('p', '', hint), action)
  }

  function renderStatus(host) {
    const expanded = !!host.querySelector('details[open]')
    host.replaceChildren()
    if (readError) {
      const line = el('div', 'sm-ui-warning')
      line.setAttribute('role', 'alert')
      const retry = remember(button('重试', 'sm-ui-text-action', () => load(true)), 'retry-list')
      line.append(el('span', '', `读取技能列表失败。${readError}`), retry)
      host.append(line)
    } else if (snapshot.complete === false || snapshot.warnings?.length) {
      const warning = el('details', 'sm-ui-warning sm-ui-warnings')
      warning.open = expanded
      warning.append(remember(el('summary', '', '部分目录或技能未能完整读取'), 'warnings'))
      const messages = snapshot.warnings?.length ? snapshot.warnings : ['可刷新技能列表后重试。']
      for (const message of messages) warning.append(el('p', '', message))
      host.append(warning)
    }
    host.hidden = !host.childElementCount
  }

  function renderList() {
    const keyword = query.trim()
    if (management) {
      Object.assign(management.preferences, { query, filter, sort })
      scopeFilters.setModes(management.preferences.modes ?? emptyModes)
    }
    listPane.setAttribute('aria-busy', String(!hasLoaded && reading))
    for (const [value, tab] of tabButtons) {
      tab.setAttribute('aria-selected', String(filter === value))
      tab.tabIndex = value === filter ? 0 : -1
    }
    const { cards: items, skillCount, packageCount } = inventoryResults(snapshot.items, packagesById, { query, filter, sort })
    const sortName = sortOptions.find(entry => entry.action === sort)?.label ?? sortOptions[0].label
    sortLabel.textContent = sortName
    labelButton(sortButton, `排序方式 · ${sortName}`)
    sortButton.hidden = items.length === 0
    results.setAttribute('aria-labelledby', tabButtons.get(filter).id)
    list.setAttribute('aria-busy', String(scanning || reading))
    listTitle.textContent = keyword ? text('skv-199', '搜索结果') : '技能列表'
    listTitle.classList.toggle('sm-ui-sr-only', !keyword)
    count.textContent = hasLoaded ? (packageCount ? `${items.length} 项 · ${skillCount} 个技能` : `共 ${skillCount} 个技能`) : '—'
    count.setAttribute('aria-label', hasLoaded ? count.textContent : '尚未读取技能数量')
    clearButton.hidden = !query
    const scanLabel = scanning || (!hasLoaded && reading) ? text('sm-r5-63', '正在扫描技能目录…') : ''
    if (progress.textContent !== scanLabel) progress.textContent = scanLabel
    if ((refreshButton.dataset.scanning === 'true') !== scanning) {
      refreshButton.dataset.scanning = String(scanning)
      refreshLabel.textContent = scanning ? text('sm-r5-60', '刷新中') : idleRefreshLabel
      labelButton(refreshButton, refreshLabel.textContent)
    }
    refreshButton.setAttribute('aria-disabled', String(scanning))
    refreshButton.setAttribute('aria-busy', String(scanning))
    renderStatus(listStatus)
    updateRows(items)
    empty.hidden = items.length > 0 || (!keyword && !projectHint.hidden) || !hasLoaded || !!readError || (snapshot.complete === false && !snapshot.items.length)
    if (empty.hidden) empty.removeAttribute('data-state')
    else {
      const emptyState = JSON.stringify([query, filter, snapshot.items.length])
      if (empty.dataset.state !== emptyState) {
        empty.dataset.state = emptyState
        renderEmpty(keyword)
      }
    }
  }

  function navigate(next, key) {
    dismissInvocationHint()
    closeMenu()
    const from = route
    if (route === 'list' && next !== 'list') { listScroll = scroller.scrollTop; returnKey = key }
    if (from === 'builtin' && next !== 'list') { moreScroll = scroller.scrollTop; moreFocus = key }
    if (from === 'package' && next !== 'package') packageView.hide()
    if (from === 'detail' && next !== 'detail') { detailFiles.hide(); clearSkillDocument() }
    if (next === 'builtin') inMore = true
    else if (next === 'list' || from === 'list') inMore = false
    if (next === 'list' || next === 'builtin' || (from === 'list' && next !== 'package')) openPackageId = null
    packageFocus = next === 'package'
    route = next
    page.dataset.view = next
    listPane.hidden = next !== 'list'
    subPane.hidden = next !== 'detail' && next !== 'directories'
    packagePane.hidden = next !== 'package'
    morePane.hidden = next !== 'builtin'
    renderCurrent()
    if (next === 'package') return
    if (next === 'list') {
      scroller.scrollTop = listScroll
      focusKey(returnKey, search)
    } else if (next === 'builtin') {
      scroller.scrollTop = from === 'list' ? 0 : moreScroll
      if (from === 'list') moreHeading.focus({ preventScroll: true })
      else focusKey(moreFocus, moreHeading)
    } else {
      scroller.scrollTop = 0
      subPane.querySelector('h1')?.focus({ preventScroll: true })
    }
  }

  function backButton() {
    const parent = route === 'detail' && packagesById.get(openPackageId)
    if (parent) return remember(button(`返回 ${parent.pkg.label || parent.pkg.name}`, 'sm-ui-back', () => navigate('package'), 'arrow-left'), 'back')
    if (inMore) return remember(button('返回内置技能', 'sm-ui-back', () => navigate('builtin'), 'arrow-left'), 'back')
    return remember(button(text('skv-301', '返回技能列表'), 'sm-ui-back', () => navigate('list'), 'arrow-left'), 'back')
  }

  function addHeading(parent, title) {
    const heading = remember(el('h1', 'sm-ui-heading', title), 'page-heading')
    heading.tabIndex = -1
    parent.append(heading)
    return heading
  }

  async function showDetail(id, key, intent = 'detail') {
    const version = ++detailVersion
    detailFiles.hide()
    clearSkillDocument()
    detailId = id
    detail = null
    detailError = ''
    detailTab = intent === 'entry' ? 'files' : 'overview'
    fileSelection = intent === 'entry' ? { entry: true, focus: true } : null
    resourceReset = true
    openChoices = null
    overviewScroll = 0
    instructionScroll = 0
    navigate('detail', key)
    try {
      const value = await api.detail(id)
      if (disposed || route !== 'detail' || detailVersion !== version) return
      if (!value) throw new Error('未找到此技能。')
      detail = value
      if (value.files) openChoices = prepareOpenChoices(value)
    } catch (error) {
      if (disposed || route !== 'detail' || detailVersion !== version) return
      detailError = errorText(error)
    }
    renderCurrent()
  }

  function locationRow(label, value) {
    const row = el('div', 'sm-ui-location-row')
    row.append(el('dt', '', label), el('dd', '', value))
    return row
  }

  const contentTabs = el('div', 'sm-ui-tabs')
  contentTabs.setAttribute('role', 'tablist')
  contentTabs.setAttribute('aria-label', '技能内容')
  detailTabs.append(contentTabs)
  const detailTabButtons = new Map()
  for (const [key, label, panel] of [['overview', '概览', overviewPane], ['files', '文件', detailFilesPane]]) {
    const tab = remember(button(label, 'sm-ui-tab', () => chooseDetailTab(key)), `detail-tab-${key}`)
    tab.id = `${prefix}-detail-${key}`
    tab.setAttribute('role', 'tab')
    panel.id = `${tab.id}-panel`
    tab.setAttribute('aria-controls', panel.id)
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', tab.id)
    contentTabs.append(tab)
    detailTabButtons.set(key, tab)
  }
  contentTabs.addEventListener('keydown', event => {
    let key
    if (event.key === 'Home') key = 'overview'
    else if (event.key === 'End') key = 'files'
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') key = detailTab === 'overview' ? 'files' : 'overview'
    else return
    event.preventDefault()
    event.stopPropagation()
    chooseDetailTab(key)
    detailTabButtons.get(key).focus({ preventScroll: true })
  })

  function chooseDetailTab(key, selection = null) {
    if (!detail || route !== 'detail' || (key === 'files' && !detail.files)) return
    if (key === detailTab && !selection) return
    if (key !== detailTab) {
      if (detailTab === 'overview') { overviewScroll = scroller.scrollTop; clearSkillDocument() }
      else detailFiles.hide()
    }
    fileSelection = selection
    detailTab = key
    paintDetailContent()
    if (key === 'overview') scroller.scrollTop = overviewScroll
  }

  function paintDetailContent() {
    const files = detail.files
    const hasFiles = !!files && typeof api.skillFile === 'function'
    if (!hasFiles) detailTab = 'overview'
    detailTabs.hidden = !hasFiles
    for (const [key, tab] of detailTabButtons) {
      const selected = key === detailTab
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    overviewPane.hidden = detailTab !== 'overview'
    detailFilesPane.hidden = detailTab !== 'files'
    if (detailTab === 'overview') {
      showInstructions(detail)
      return
    }
    const selection = fileSelection
    fileSelection = null
    detailFiles.show({ id: detailId, root: files.root, browse: files.canBrowse,
      file: selection?.path || (selection?.entry || !files.canBrowse ? files.entryPath : undefined),
      reset: resourceReset || selection?.root, focus: selection?.focus })
    resourceReset = false
    if (selection?.focus) scrollToFocusedFile()
  }

  function scrollToFocusedFile() {
    const crumb = detailFilesPane.querySelector('[aria-current="page"]')
    if (crumb && doc.activeElement === crumb) crumb.scrollIntoView({ block: 'nearest' })
  }

  const openControl = el('div', 'sm-ui-open-split')
  openControl.setAttribute('role', 'group')
  openControl.setAttribute('aria-label', '打开技能文件')
  const viewEntry = remember(button('在 DSH 中查看', 'sm-ui-button', () => chooseDetailTab('files', { entry: true, focus: true }), 'file-text', 14), 'open-file')
  const openWith = remember(button('', 'sm-ui-button', undefined, 'chevron-down', 12), 'open-with')
  menuTrigger(openWith, '选择打开方式', showOpenMenu)
  openControl.append(viewEntry, openWith)

  function prepareOpenChoices(item) {
    const entries = [{ action: 'preview', label: 'DSH 内置预览', icon: 'file-text' }]
    if (item.files.canBrowse) entries.push({ action: 'browse', label: '浏览技能目录', icon: 'folder-open' })
    const choices = { entries, loading: null, failed: false }
    if (item.files.archived || !api.openOptions || !api.openItem) return choices
    choices.loading = Promise.resolve().then(() => api.openOptions(item.id)).then(result => {
      result.applications.forEach((app, index) => entries.push({ action: `app:${app.id}`, icon: 'arrow-up-right',
        label: `${app.name}${app.isDefault ? '（系统默认）' : ''}`, separatorBefore: index === 0 }))
      if (result.canReveal) entries.push({ action: 'reveal', label: '显示文件位置', icon: 'folder-open', separatorBefore: true })
    }).catch(error => {
      choices.failed = true
      entries.push({ action: 'unavailable', label: '无法读取本机应用', description: errorText(error), disabled: true, separatorBefore: true })
    }).finally(() => { choices.loading = null })
    return choices
  }

  async function showOpenMenu(first) {
    if (!detail?.files || route !== 'detail') return
    if (pendingOpen || activeMenu?.anchor === openWith) { closeMenu(true); return }
    const item = detail
    const choices = openChoices ??= prepareOpenChoices(item)
    if (choices.loading) {
      closeMenu()
      const events = new AbortController()
      pendingOpen = events
      openWith.setAttribute('aria-busy', 'true')
      openWith.title = '正在读取本机打开方式…'
      const outside = event => { if (!openWith.contains(event.target)) closeMenu() }
      doc.addEventListener('pointerdown', outside, { capture: true, signal: events.signal })
      doc.addEventListener('focusin', outside, { signal: events.signal })
      doc.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true) }
        else if (event.key === 'Tab') closeMenu()
      }, { capture: true, signal: events.signal })
      await choices.loading
      if (events.signal.aborted) return
      closeMenu()
      if (disposed || detail !== item || route !== 'detail' || !openWith.isConnected) return
    }
    if (choices.failed) openChoices = null
    openMenu(openWith, 'open', choices.entries, action => {
      if (action === 'preview') chooseDetailTab('files', { entry: true, focus: true })
      else if (action === 'browse') chooseDetailTab('files', { root: true, focus: true })
      else launchFileAction(item, action)
    }, first)
  }

  async function launchFileAction(item, action) {
    const reveal = action === 'reveal'
    if (!reveal && !action.startsWith('app:')) return
    try { await api.openItem(item.id, reveal ? 'directory' : 'file', reveal ? undefined : action.slice(4)) }
    catch (error) {
      if (route === 'detail' && detail === item) {
        openChoices = null
        notify(errorText(error), { key: `open-${item.id}`, error: true })
      }
    }
  }

  function clearSkillDocument() {
    if (!skillDocument) return
    if (skillDocument.region) instructionScroll = skillDocument.region.scrollTop
    skillDocument.dispose?.()
    skillDocument.section.remove()
    skillDocument = null
  }

  function showInstructions(item) {
    if (skillDocument?.source === detail) return
    clearSkillDocument()
    const section = el('section', 'sm-ui-detail-section sm-ui-instructions')
    const title = text('skv-324', '使用说明')
    section.append(el('h2', '', title))
    overviewPane.append(section)
    const view = skillDocument = { source: detail, section }
    if (typeof detail.content === 'string' && detail.content.trim()) {
      const target = el('div', 'sm-document-scroll')
      section.append(target)
      const files = detail.files
      const topBeforeMount = scroller.scrollTop
      view.dispose = renderMarkdown(target, detail.content, {
        label: `${item.name} ${title}`, filePath: files?.entryPath,
        onOpenFile: files?.canBrowse ? path => {
          if (skillDocument === view) chooseDetailTab('files', { path, focus: true })
        } : undefined,
        onReady: region => {
          if (skillDocument !== view) return
          view.region = region
          region.scrollTop = instructionScroll
          if (overviewScroll && scroller.scrollTop === topBeforeMount) scroller.scrollTop = overviewScroll
        },
      })
    } else section.append(el('p', 'sm-ui-subtitle', '该来源未提供说明正文。'))
  }

  function renderDetail() {
    if (detailSummary.parentNode !== subPane) subPane.replaceChildren(detailSummary, detailTabs, overviewPane, detailFilesPane)
    const current = itemsById.get(detailId)
    if (!detail || detailError || (!current && hasLoaded)) {
      detailFiles.hide()
      clearSkillDocument()
      detailTabs.hidden = overviewPane.hidden = detailFilesPane.hidden = true
    }
    if (!current && hasLoaded) {
      detailSummary.replaceChildren(backButton())
      addHeading(detailSummary, '技能详情')
      detailSummary.append(el('p', 'sm-ui-subtitle', '技能列表中已找不到这项技能。'))
      return
    }
    const item = { ...detail, ...current }
    const title = item.name || '技能详情'
    const top = el('div', 'sm-ui-detail-head')
    const tile = el('span', 'sm-ui-detail-tile')
    const appearance = skillAppearance(title)
    tile.style.color = appearance.color
    tile.append(penIcon(appearance.icon, 30))
    const copy = el('div', 'sm-ui-detail-copy')
    addHeading(copy, title)
    if (item.description) copy.append(el('p', 'sm-ui-subtitle', item.description))
    top.append(tile, copy)
    if (detail?.files && api.skillFile) top.append(openControl)
    detailSummary.replaceChildren(backButton(), top)
    if (detailError) {
      const error = el('div', 'sm-ui-warning')
      error.setAttribute('role', 'alert')
      error.append(el('span', '', detailError), button('重试', 'sm-ui-text-action', () => showDetail(detailId, returnKey)))
      detailSummary.append(error)
      return
    }
    if (!detail) {
      const loading = el('p', 'sm-ui-subtitle', '正在读取技能说明…')
      loading.setAttribute('role', 'status')
      detailSummary.append(loading)
      return
    }
    const status = el('section', 'sm-ui-detail-status')
    const label = el('div', 'sm-ui-status-copy')
    const toggleable = canToggle(item)
    const state = skillState(item, snapshot.mode)
    const invocationDetail = el('p', 'sm-ui-subtitle', state.detail)
    invocationDetail.id = `${prefix}-detail-invocation`
    label.append(el('h2', '', '调用方式'), invocationDetail)
    if (!toggleable && item.toggleReason && (state.model || state.user)) label.append(el('p', 'sm-ui-subtitle', item.toggleReason))
    const switchLabel = 'Agent 自动调用设置'
    status.append(label, el('span', 'sm-ui-state-label', toggleable ? switchLabel : state.label))
    if (toggleable) {
      const control = remember(button('', 'sm-ui-detail-switch', () => toggle(item.id, !item.enabled)), 'detail-switch')
      control.append(el('span'))
      applySwitch(control, item)
      control.setAttribute('aria-describedby', invocationDetail.id)
      control.title = state.detail
      status.append(control)
    }
    const location = el('section', 'sm-ui-detail-section')
    location.append(el('h2', '', text('skv-316', '文件位置')))
    const fields = el('dl', 'sm-ui-location')
    const source = originLabel(item)
    if (detail.files || item.path) {
      fields.append(locationRow(detail.files?.canBrowse ? '技能根目录' : '所在目录', detail.files?.root || containingPath(item)),
        locationRow('说明文件', detail.files?.entryPath || item.path.split(/[/\\]/).pop()))
      if (detail.files?.archived) fields.append(locationRow('存储方式', 'DSH 应用归档，可在“文件”中浏览。'))
    } else if (!item.resourceBase) fields.append(locationRow('说明形式', '由提供方直接提供正文'))
    const category = groupNames.get(listGroup(item))
    const origin = locationRow('来源', category === source ? source : `${category} · ${source}`)
    origin.classList.add('sm-ui-origin')
    fields.append(origin)
    if (item.shadowedBy) {
      const winner = itemsById.get(item.shadowedBy)
      fields.append(locationRow('同名技能', winner ? `优先使用${originLabel(winner)}中的 ${winner.name}` : '另一个来源的同名技能优先使用'))
    }
    location.append(fields)
    const canRemove = item.canRemove && api.prepareRemoval
    const removal = canRemove
      ? remember(button('删除技能…', 'sm-ui-button sm-ui-destructive', () => startRemoval('skill', item.id, 'remove-skill')), 'remove-skill')
      : el('p', 'sm-ui-subtitle', item.package ? '请从所属技能包管理此技能。'
        : [categoryOf(item) === 'user' ? item.removeReason : '', removalOrigin(item)].filter(Boolean).join(' '))
    removal.classList.add('sm-ui-removal-action')
    if (canRemove) removal.setAttribute('aria-haspopup', 'dialog')
    location.append(removal)
    overviewFacts.replaceChildren(status, location)
    paintDetailContent()
  }

  function renderDirectories() {
    const head = el('div', 'sm-ui-dir-head')
    const copy = el('div')
    addHeading(copy, text('sm-r5-605', '技能目录'))
    copy.append(el('p', 'sm-ui-subtitle', text('sm-r5-606', '添加自定义目录后，DSH 会扫描其中的技能。')))
    const add = remember(button(text('sm-r5-608', '添加目录'), 'sm-ui-button sm-ui-primary', () => openDirectoryDialog(), 'plus'), 'add-directory')
    head.append(copy, add)
    const status = el('div')
    renderStatus(status)
    const configured = snapshot.directories.filter(dir => dir.kind === 'personal' || dir.kind === 'custom')
    const discovered = snapshot.directories.filter(dir => dir.kind !== 'personal' && dir.kind !== 'custom')
    const destinations = el('section', 'sm-ui-destinations')
    destinations.append(el('h2', '', text('sm-r5-611', '导入存放目录')))
    const table = el('table', 'sm-ui-dir-table')
    table.setAttribute('aria-label', text('sm-r5-611', '导入存放目录'))
    const tableHead = table.createTHead().insertRow()
    for (const [id, label] of [['sm-r5-599', '目录名称'], ['sm-r5-600', '路径'], ['sm-r5-601', '来源'], ['sm-r5-602', '操作']]) {
      const th = el('th', '', text(id, label))
      th.scope = 'col'
      tableHead.append(th)
    }
    const body = table.createTBody()
    for (const dir of configured) {
      const row = body.insertRow()
      const name = row.insertCell()
      const nameGroup = el('div', 'sm-ui-dir-name')
      const tile = el('span', 'sm-ui-dir-tile')
      tile.append(icon('folder', 18))
      nameGroup.append(tile, el('strong', '', dir.label))
      if (dir.kind === 'personal' && dir.writable) nameGroup.append(el('span', 'sm-ui-badge', '默认导入'))
      name.append(nameGroup)
      const path = row.insertCell()
      path.className = 'sm-ui-dir-path'
      path.textContent = dir.displayPath || dir.path
      path.title = dir.path
      const source = row.insertCell()
      source.className = 'sm-ui-dir-source'
      source.textContent = dir.kind === 'personal' ? 'DSH' : '自定义'
      if (!dir.writable) source.append(el('span', 'sm-ui-readonly-note', '只读'))
      const actions = row.insertCell()
      if (dir.kind === 'custom' && dir.removable !== false) {
        const remove = remember(button('移除', 'sm-ui-dir-remove', () => openDirectoryDialog(dir)), `remove-${dir.id}`)
        remove.setAttribute('aria-label', `移除目录 ${dir.label}`)
        actions.append(remove)
      }
    }
    destinations.append(table)
    if (!configured.length && !readError && snapshot.complete !== false) {
      destinations.append(el('p', 'sm-ui-subtitle', hasLoaded ? '当前没有已配置的存放目录。' : '正在读取目录…'))
    }

    const auto = el('section', 'sm-ui-auto-dirs')
    const autoHead = el('div', 'sm-ui-auto-head')
    autoHead.append(el('h2', '', text('sm-r5-639', '自动发现的目录')))
    if (discovered.length && discovered.every(dir => !dir.writable)) {
      const badge = el('span', 'sm-ui-readonly')
      badge.append(icon('lock-keyhole', 14), el('span', '', text('sm-r5-642', '只读')))
      autoHead.append(badge)
    }
    auto.append(autoHead, el('p', 'sm-ui-subtitle', text('sm-r5-640', '项目路径相对于当前项目的根目录。')))
    const tiles = el('dl', 'sm-ui-discovered-grid')
    for (const dir of discovered) {
      const tile = el('div', 'sm-ui-discovered')
      tile.append(el('dt', '', dir.label || sourceName(dir.kind)), el('dd', '', dir.displayPath || dir.path))
      tile.title = dir.path
      tiles.append(tile)
    }
    if (discovered.length) auto.append(tiles)
    else if (!readError && snapshot.complete !== false) {
      auto.append(el('p', 'sm-ui-no-dirs', hasLoaded ? '当前没有自动发现的目录。' : '正在读取目录…'))
    }
    subPane.replaceChildren(backButton(), head, status, destinations, auto)
  }

  function openDirectoryDialog(dir = null) {
    if (directoryDialog || disposed) return
    const triggerKey = dir ? `remove-${dir.id}` : 'add-directory'
    const dialog = el('dialog', `sm-ui-dialog${dir ? ' sm-ui-remove-dialog' : ''}`)
    const titleId = `${prefix}-dialog-title`
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-labelledby', titleId)
    const form = el('form', 'sm-ui-dialog-form')
    const head = el('header', 'sm-ui-dialog-head')
    const title = el('h2', '', dir ? text('sm-r5-694', '移除目录？') : text('sm-r5-674', '添加目录'))
    title.id = titleId
    let saving = false
    let picking = false
    const live = () => !disposed && directoryDialog?.node === dialog
    function close(restore = true) {
      if (dialog.open) dialog.close()
      dialog.remove()
      if (directoryDialog?.node === dialog) directoryDialog = null
      if (restore && !disposed) focusKey(triggerKey, subPane.querySelector('[data-sm-focus="add-directory"]'))
    }
    const dismiss = () => { if (!saving) close() }
    const x = labelButton(button('', 'sm-ui-dialog-close', dismiss, 'x'), '关闭')
    head.append(title, x)
    const content = el('div', 'sm-ui-dialog-content')
    const path = el('input', 'sm-ui-input sm-ui-path-input')
    const name = el('input', 'sm-ui-input')
    const error = el('p', 'sm-ui-form-error')
    error.setAttribute('role', 'alert')
    error.hidden = true
    const showError = message => { error.hidden = !message; error.textContent = message }
    const browse = button(text('sm-r5-664', '选择文件夹'), 'sm-ui-button sm-ui-browse', async () => {
      if (saving || picking) return
      picking = true
      updateControls()
      try {
        const selected = await api.pick('directory')
        if (!live()) return
        const value = typeof selected === 'string' ? selected : selected?.path
        if (value) { path.value = value; showError(''); path.focus() }
      } catch (reason) { if (live()) showError(errorText(reason)) }
      finally { picking = false; if (live()) updateControls() }
    }, 'folder-open')
    const labelFor = (field, suffix, caption) => {
      field.id = `${prefix}-dir-${suffix}`
      const label = el('label', 'sm-ui-field-label', caption)
      label.htmlFor = field.id
      return label
    }
    if (dir) {
      const card = el('div', 'sm-ui-remove-target')
      const lines = el('div')
      lines.append(el('strong', '', dir.label), el('span', '', dir.displayPath || dir.path))
      card.append(icon('folder', 20), lines)
      content.append(card, el('p', 'sm-ui-remove-copy', text('sm-r5-688', 'DSH 将停止扫描此目录。已有技能文件会保留在原处。')))
    } else {
      head.append(el('p', 'sm-ui-subtitle', text('sm-r5-675', '选择文件夹，或直接输入目录路径。')))
      path.type = name.type = 'text'
      path.required = true
      path.autocomplete = name.autocomplete = 'off'
      path.spellcheck = false
      const pathLine = el('div', 'sm-ui-path-line')
      pathLine.append(path, browse)
      content.append(labelFor(path, 'path', text('sm-r5-660', '目录路径')), pathLine, labelFor(name, 'name', text('sm-r5-666', '名称（可选）')), name)
      path.addEventListener('input', () => { showError(''); updateControls() })
    }
    content.append(error)
    const footer = el('footer', 'sm-ui-dialog-footer')
    const cancel = button(text('sm-r5-670', '取消'), 'sm-ui-button', dismiss)
    const submitLabel = dir ? text('sm-r5-692', '移除目录') : text('sm-r5-672', '添加目录')
    const submit = button(submitLabel, 'sm-ui-button sm-ui-primary')
    submit.type = 'submit'
    function updateControls() {
      x.disabled = cancel.disabled = path.disabled = name.disabled = saving
      browse.disabled = saving || picking || !api.pick
      submit.disabled = saving || picking || (!dir && !path.value.trim())
      submit.textContent = saving ? (dir ? '正在移除…' : '正在添加…') : submitLabel
      form.setAttribute('aria-busy', String(saving || picking))
    }
    form.addEventListener('submit', async event => {
      event.preventDefault()
      if (submit.disabled || !live()) return
      saving = true
      updateControls()
      showError('')
      const enteredPath = path.value.trim()
      const enteredName = name.value.trim()
      try {
        await ordered(async () => {
          const result = dir ? await api.removeDirectory(dir.id) : await api.addDirectory(enteredPath, enteredName || undefined)
          // A committed directory edit must not be submitted again if reloading fails.
          try { await reconcile(result) } catch (reason) { reportReadError(reason) }
          if (!live()) return
          close()
          const label = dir?.label || enteredName || result?.directories?.find(entry => entry.path === enteredPath)?.label || enteredPath
          notify(dir ? `已移除${label}` : `已添加${label}，可在导入时选择`, { key: 'directories' })
        })
      } catch (reason) {
        if (!live()) return
        saving = false
        updateControls()
        showError(errorText(reason))
        const retryFocus = dir ? cancel : path
        retryFocus.focus()
      }
    })
    dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss() })
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return
      const rect = dialog.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss()
    })
    footer.append(cancel, submit)
    form.append(head, content, footer)
    dialog.append(form)
    root.append(dialog)
    directoryDialog = { node: dialog, close }
    updateControls()
    dialog.showModal()
    const initialFocus = dir ? cancel : path
    initialFocus.focus()
  }

  function renderCurrent() {
    if (disposed) return
    const previous = page.contains(doc.activeElement) ? doc.activeElement : null
    const key = previous?.dataset.smFocus
    if (route === 'list') renderList()
    else if (route === 'builtin') renderMore()
    else if (route === 'detail') renderDetail()
    else if (route === 'package') {
      const bundle = packagesById.get(openPackageId)
      if (bundle) {
        packageView.show(bundle.pkg, bundle.members, packageQuery, { reset: packageReset, filter: packageFilter, sort, mode: snapshot.mode, focus: packageFocus,
          backLabel: inMore ? '返回内置技能' : '返回技能列表', removalOrigin: removalOrigin(bundle.members[0]) })
        packageReset = false
        packageFocus = false
      } else {
        packageView.hide()
        packagePane.replaceChildren(backButton(), el('p', 'sm-ui-subtitle', '此技能包已移除。'))
      }
    }
    else renderDirectories()
    if (key && !previous.isConnected && doc.activeElement === doc.body) {
      focusKey(key, navigationFocus())
    }
  }

  root.addEventListener('keydown', event => {
    if (route !== 'list' || event.isComposing || activeMenu || root.querySelector('dialog[open]')) return
    const target = event.target
    if (event.key === 'Escape' && target === search && query) {
      event.preventDefault()
      event.stopPropagation()
      clearSearch()
    } else if (((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') ||
      (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !target.closest('input, textarea, select, [contenteditable="true"]'))) {
      event.preventDefault()
      search.focus()
      search.select()
    }
  }, { signal: scope.signal })
  page.dataset.view = 'list'
  attachHeaderScroll(scroller, header, scope.signal)
  void load()
  queueMicrotask(() => void refreshWorkspaceSkills())
  if (management?.focus) focusKey(management.focus, search)

  return function dispose() {
    if (disposed) return
    disposed = true
    scope.abort()
    closeMenu()
    clearSkillDocument()
    detailFiles.dispose()
    flow?.cleanup()
    removalDialog?.cleanup()
    packageView.dispose()
    directoryDialog?.close(false)
    for (const key of notices.keys()) dismissNotice(key)
    rows.clear()
    packageRows.clear()
    root.remove()
  }
}
