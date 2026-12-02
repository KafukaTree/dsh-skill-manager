import { controlIcon } from './control-icon.mjs'

function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let amount = bytes
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++ }
  return `${Number(amount.toFixed(unit && amount < 10 ? 1 : 0))} ${units[unit]}`
}

function fileType(name) {
  const ext = /\.([\p{L}\d]+)$/u.exec(name)?.[1].toLowerCase()
  if (ext === 'md' || ext === 'markdown') return 'Markdown'
  if (ext === 'yml') return 'YAML'
  return ext ? ext.toUpperCase() : '文件'
}

// The owner supplies host operations scoped to the selected resource. A flat skill
// supplies its entry path with browse disabled and never navigates its parent folder.
export function createFileView(container, api, { renderMarkdown } = {}) {
  const doc = container.ownerDocument
  const scroller = container.closest('.sm-ui-scroll') || container

  function el(tag, className, text) {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text != null) node.textContent = text
    return node
  }

  function button(className, text, action) {
    const node = el('button', className, text)
    node.type = 'button'
    node.addEventListener('click', action)
    return node
  }

  function iconButton(label, icon, action) {
    const node = button('sm-ui-icon-button', '', action)
    node.setAttribute('aria-label', label)
    node.title = label
    node.append(controlIcon(icon, 14))
    return node
  }

  function rightArrow() {
    const arrow = controlIcon('arrow-left', 12)
    arrow.classList.add('sm-pkg-arrow')
    return arrow
  }

  const filesPanel = el('div', 'sm-file-view')
  filesPanel.hidden = true
  const rootLocation = el('div', 'sm-pkg-root')
  const rootPath = el('code', 'sm-pkg-root-value')
  rootLocation.append(el('span', 'sm-pkg-root-label', '根路径'), rootPath)
  const navigation = el('nav', 'sm-pkg-path')
  navigation.setAttribute('aria-label', '文件路径')
  const up = iconButton('返回上一级目录', 'arrow-left', goUp)
  up.setAttribute('aria-keyshortcuts', 'Escape Alt+ArrowUp')
  up.title = '返回上一级目录（Esc）'
  const crumbs = el('ol', 'sm-pkg-crumbs')
  navigation.append(up, crumbs)
  const fileList = el('ul', 'sm-pkg-list')
  fileList.setAttribute('aria-label', '目录内容')
  const preview = el('section', 'sm-pkg-preview')
  preview.setAttribute('aria-label', '文件预览')
  const fileNote = el('p', 'sm-pkg-note')
  fileNote.setAttribute('role', 'status')
  const retryBox = el('div', 'sm-ui-warning')
  const reason = el('span')
  reason.setAttribute('role', 'alert')
  const retry = button('sm-ui-text-action', '重试', () => readLocation())
  retryBox.append(reason, retry)
  const more = button('sm-ui-button sm-pkg-more', '加载更多', () => readLocation())
  filesPanel.append(rootLocation, navigation, fileList, preview, fileNote, retryBox, more)
  container.append(filesPanel)

  let resource = null
  let path = ''
  let file = null
  let markdown = null
  let pending = false
  let request = 0
  let disposed = false
  const folders = new Map()
  const positions = new Map()
  const documentPositions = new Map()
  const entryButtons = new Map()
  const currentCrumb = () => crumbs.lastElementChild?.lastElementChild

  function screenKey() {
    return file ? `file:${file.path}` : `directory:${path}`
  }

  function saveScroll() {
    // A pending preview can be shorter than the document previously read here.
    const waiting = file && (!file.data || (markdown && !markdown.region))
    if (waiting && positions.has(screenKey())) return
    positions.set(screenKey(), scroller.scrollTop)
  }
  function restoreScroll() { scroller.scrollTop = positions.get(screenKey()) || 0 }

  function unmountMarkdown() {
    if (!markdown) return
    const { filePath, region, dispose } = markdown
    markdown = null
    if (region) documentPositions.set(filePath, region.scrollTop)
    dispose?.()
  }

  function invalidate() {
    request++
    pending = false
    unmountMarkdown()
  }

  function directory() {
    if (!folders.has(path)) folders.set(path, { entries: [], loaded: false, next: 0, error: '' })
    return folders.get(path)
  }

  function openLocation(nextPath, nextFile = null) {
    if (!resource.browse) return
    if (nextPath === path && nextFile?.path === file?.path) return
    const previous = file?.path || path
    const prefix = nextPath ? `${nextPath}/` : ''
    const child = !nextFile && previous.startsWith(prefix) && previous !== nextPath
      ? prefix + previous.slice(prefix.length).split('/')[0] : undefined
    saveScroll()
    invalidate()
    path = nextPath
    file = nextFile ? { ...nextFile, data: null, error: '' } : null
    showLocation(child)
    restoreScroll()
    const target = entryButtons.get(child) || currentCrumb()
    target?.focus({ preventScroll: true })
  }

  function goUp() {
    if (file) openLocation(path)
    else if (path) openLocation(path.split('/').slice(0, -1).join('/'))
  }

  filesPanel.addEventListener('keydown', event => {
    if (!resource?.browse || (!file && !path) || event.defaultPrevented || event.isComposing) return
    if (event.key === 'Escape' || (event.altKey && event.key === 'ArrowUp')) {
      event.preventDefault()
      event.stopPropagation()
      goUp()
    }
  })

  function renderCrumbs() {
    const chain = []
    if (resource.browse) {
      chain.push({ name: '根目录', path: '' })
      for (const name of path.split('/').filter(Boolean)) {
        chain.push({ name, path: [chain.at(-1).path, name].filter(Boolean).join('/') })
      }
    }
    if (file) chain.push(file)
    crumbs.replaceChildren(...chain.map((part, index) => {
      const li = el('li')
      const current = index === chain.length - 1
      const segment = current ? el('span', '', part.name) : button('sm-pkg-crumb', part.name, () => openLocation(part.path))
      if (current) { segment.setAttribute('aria-current', 'page'); segment.tabIndex = -1 }
      segment.title = part.path || resource.root || '根目录'
      li.append(segment)
      return li
    }))
    up.hidden = !resource.browse || (!path && !file)
  }

  function entryRow(entry) {
    const row = el('li')
    const link = entry.kind === 'link'
    const isDirectory = entry.kind === 'directory'
    const node = link ? el('div', 'sm-pkg-row sm-pkg-link') : button('sm-pkg-row', '', () => {
      if (isDirectory) openLocation(entry.path)
      else openLocation(path, entry)
    })
    if (!link) entryButtons.set(entry.path, node)
    const kind = link ? '符号链接' : isDirectory ? '目录' : fileType(entry.name)
    const meta = [kind, entry.kind === 'file' ? sizeLabel(entry.size) : ''].filter(Boolean).join(' · ')
    node.append(controlIcon(link ? 'link' : isDirectory ? 'folder' : 'file', 16), el('span', 'sm-pkg-entry-name', entry.name), el('span', 'sm-pkg-entry-meta', meta))
    if (!link) node.append(rightArrow())
    row.append(node)
    return row
  }

  function mountMarkdown(content, label, previousTop) {
    const target = el('div', 'sm-document-scroll')
    preview.append(target)
    const view = { filePath: file.path, region: null, dispose: null }
    markdown = view
    const loadingTop = scroller.scrollTop
    view.dispose = renderMarkdown(target, content, {
      label, filePath: view.filePath, packageId: resource.id,
      onReady(region) {
        if (markdown !== view || view.region === region) return
        view.region = region
        region.scrollTop = documentPositions.get(view.filePath) || 0
        if (previousTop && scroller.scrollTop === loadingTop) scroller.scrollTop = previousTop
      },
      onOpenFile: resource.browse ? relativePath => {
        if (markdown !== view) return
        const parts = relativePath.split('/')
        const name = parts.pop()
        openLocation(parts.join('/'), { name, path: relativePath })
      } : undefined,
    })
  }

  function renderPreview(previousTop) {
    unmountMarkdown()
    preview.replaceChildren()
    if (!file?.data) return
    preview.hidden = false
    const { kind, content, size, truncated } = file.data
    const type = fileType(file.name)
    const labels = [type]
    if (kind === 'binary') labels.push('二进制文件')
    labels.push(sizeLabel(size))
    if (truncated) labels.push('仅显示开头部分')
    preview.append(el('p', 'sm-pkg-file-meta', labels.filter(Boolean).join(' · ')))
    if (kind === 'text' && content) {
      const label = `${file.name} 正文`
      if (type === 'Markdown' && renderMarkdown) {
        try {
          mountMarkdown(content, label, previousTop)
        } catch (error) {
          unmountMarkdown()
          file.data = null
          file.error = error?.message || String(error || '预览失败，请重试。')
        }
        return
      }
      const body = el('pre', 'sm-pkg-file-text', content)
      body.tabIndex = 0
      body.setAttribute('aria-label', label)
      preview.append(body)
    } else if (kind === 'text') preview.append(el('p', 'sm-pkg-note', '文件为空。'))
  }

  function renderReadState() {
    const state = file || directory()
    fileList.hidden = !!file || !resource.browse
    preview.hidden = !file?.data
    fileList.setAttribute('aria-busy', String(!file && pending))
    preview.setAttribute('aria-busy', String(!!file && pending))
    more.hidden = !!file || !state.loaded || state.next === null || !!state.error
    more.setAttribute('aria-disabled', String(pending))
    retryBox.hidden = !state.error
    retry.setAttribute('aria-disabled', String(pending))
    if (reason.textContent !== state.error) reason.textContent = state.error
    fileNote.textContent = pending ? (file ? '正在读取文件…' : '正在读取目录…')
      : !file && state.loaded && !state.entries.length ? '目录为空。' : ''
    fileNote.hidden = !fileNote.textContent
  }

  function showLocation(focusPath) {
    if (rootPath.textContent !== (resource.root || '')) rootPath.textContent = resource.root || ''
    rootLocation.hidden = !resource.root
    renderCrumbs()
    entryButtons.clear()
    fileList.replaceChildren(...(file ? [] : directory().entries.map(entryRow)))
    renderPreview(positions.get(screenKey()))
    renderReadState()
    const state = file || directory()
    if ((file || resource.browse) && !state.error && !(file ? file.data : state.loaded)) void readLocation(focusPath)
  }

  async function readLocation(focusPath) {
    if (pending || disposed || filesPanel.hidden) return
    const state = file || directory()
    if (!file && state.next === null) return
    const version = ++request
    let firstAddedButton
    pending = true
    renderReadState()
    const previousTop = file && positions.get(screenKey())
    if (previousTop) scroller.scrollTop = previousTop
    const loadingTop = scroller.scrollTop
    let resumeReading = false
    try {
      if (file) {
        const result = await api.file(file.path)
        if (version !== request) return
        resumeReading = previousTop > 0 && scroller.scrollTop === loadingTop
        state.error = ''
        state.data = result
        renderPreview(resumeReading ? previousTop : undefined)
      } else {
        const result = await api.entries(path, state.next)
        if (version !== request) return
        if (result.root && result.root !== resource.root) {
          resource.root = result.root
          rootPath.textContent = result.root
          rootLocation.hidden = false
        }
        const existing = new Set(state.entries.map(entry => entry.path))
        const added = []
        for (const entry of result.entries) if (!existing.has(entry.path)) {
          existing.add(entry.path)
          state.entries.push(entry)
          added.push(entryRow(entry))
        }
        state.loaded = true
        state.next = result.nextOffset
        fileList.append(...added)
        firstAddedButton = added.find(row => row.firstElementChild?.tagName === 'BUTTON')?.firstElementChild
        state.error = ''
      }
    } catch (error) {
      if (version !== request) return
      state.error = error?.message || String(error || '读取失败，请重试。')
    } finally {
      if (version === request) {
        pending = false
        const active = doc.activeElement
        renderReadState()
        if (resumeReading && !markdown) scroller.scrollTop = previousTop
        if (active === more || active === retry) {
          const target = state.error ? retry : firstAddedButton || (more.hidden ? currentCrumb() : more)
          target?.focus({ preventScroll: true })
        } else if (focusPath && active === currentCrumb()) {
          entryButtons.get(focusPath)?.focus({ preventScroll: true })
        }
      }
    }
  }

  function hide() {
    if (filesPanel.hidden) return
    saveScroll()
    invalidate()
    filesPanel.hidden = true
  }

  function show({ id, root, file: entry, browse = !!api.entries, reset = false, focus = false }) {
    if (disposed) return
    const fresh = !resource || resource.id !== id || resource.browse !== browse || resource.suppliedRoot !== root || reset
    const entering = filesPanel.hidden
    if (fresh) {
      invalidate()
      resource = { id, root, suppliedRoot: root, browse }
      folders.clear()
      positions.clear()
      documentPositions.clear()
      path = ''
      file = null
    }
    filesPanel.hidden = false
    const opening = entry && entry !== file?.path
    if (opening) {
      if (!fresh && !entering) {
        saveScroll()
        invalidate()
      }
      const parts = entry.split('/')
      file = { name: parts.pop(), path: entry, data: null, error: '' }
      path = parts.join('/')
    }
    if (fresh || entering || opening) {
      showLocation()
      restoreScroll()
    }
    if (focus) currentCrumb()?.focus({ preventScroll: true })
  }

  function dispose() {
    hide()
    disposed = true
    folders.clear()
    positions.clear()
    documentPositions.clear()
    entryButtons.clear()
    filesPanel.remove()
  }

  return { show, hide, dispose }
}
