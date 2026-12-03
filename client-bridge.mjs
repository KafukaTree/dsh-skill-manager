import { limits } from './import-limits.mjs'

const channel = '/dsh-skill-manager'
const mib = 1024 * 1024

function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details })
}

function unwrap(result) {
  if (result?.ok === true) return result.value
  const error = result?.error
  throw failure(error?.code || 'INVALID_RESPONSE', error?.message || '技能管理器收到了无效的响应。', error?.details)
}

function chooseFile(container, signal) {
  if (signal.aborted) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const input = container.ownerDocument.createElement('input')
    input.type = 'file'
    input.accept = '.md,.skill,.zip'
    input.hidden = true
    const cleanup = () => {
      input.remove()
      signal.removeEventListener('abort', cancel)
    }
    const finish = file => { cleanup(); resolve(file) }
    const cancel = () => finish(null)
    input.onchange = () => finish(input.files?.[0] ?? null)
    input.oncancel = cancel
    signal.addEventListener('abort', cancel, { once: true })
    container.append(input)
    try {
      input.click()
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function fileCollection() {
  const files = []
  let bytes = 0
  return {
    files,
    add(file, path) {
      const archive = !path.includes('/') && /\.(?:zip|skill)$/i.test(file.name)
      const limit = archive ? limits.archive : limits.file
      if (file.size > limit) throw failure('UPLOAD_LIMIT', `“${file.name}”超过 ${limit / mib} MiB 的上传上限。`)
      bytes += file.size
      if (files.length >= limits.entries || bytes > limits.bundle) {
        throw failure('UPLOAD_LIMIT', `一次最多上传 ${limits.entries} 个文件，总大小上限为 ${limits.bundle / mib} MiB。`)
      }
      files.push({ file, path })
    },
  }
}

async function collectEntry(entry, parent, collection, signal) {
  signal.throwIfAborted()
  const path = parent ? `${parent}/${entry.name}` : entry.name
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    collection.add(file, path)
    return
  }
  const reader = entry.createReader()
  // A reader can return several batches for a single directory. Only the
  // final empty batch signals that all of its children have been enumerated.
  while (true) {
    signal.throwIfAborted()
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (!batch.length) return
    for (const child of batch) await collectEntry(child, path, collection, signal)
  }
}

async function collectHandle(handle, parent, collection, signal) {
  signal.throwIfAborted()
  const path = parent ? `${parent}/${handle.name}` : handle.name
  if (handle.kind === 'file') {
    collection.add(await handle.getFile(), path)
    return
  }
  for await (const child of handle.values()) await collectHandle(child, path, collection, signal)
}

async function collectDrop(transfer, signal) {
  // The drag data store is protected after the drop event returns. Capture
  // every entry, handle promise and File synchronously before the first await.
  const fallback = Array.from(transfer.files || [])
  const roots = Array.from(transfer.items || []).filter(item => item.kind === 'file').map(item => {
    const entry = item.webkitGetAsEntry?.()
    const handle = !entry && item.getAsFileSystemHandle?.().catch(() => null)
    return { entry, handle, file: item.getAsFile?.() }
  })
  const collection = fileCollection()
  if (!roots.length) {
    for (const file of fallback) collection.add(file, file.webkitRelativePath || file.name)
  } else {
    for (const [index, root] of roots.entries()) {
      if (root.entry) {
        await collectEntry(root.entry, '', collection, signal)
        continue
      }
      const handle = await root.handle
      if (handle) {
        await collectHandle(handle, '', collection, signal)
        continue
      }
      const file = root.file || fallback[index]
      if (!file) throw failure('UNREADABLE_SOURCE', '无法读取拖入的项目，请用文件或文件夹选择器打开。')
      collection.add(file, file.webkitRelativePath || file.name)
    }
  }
  if (!collection.files.length) throw failure('EMPTY_SOURCE', '请拖入技能文档、压缩包或包含 SKILL.md 的文件夹。')
  return collection.files
}

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  const chunks = []
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)))
  }
  return btoa(chunks.join(''))
}

function sourceFields(source) {
  const { type, id } = source
  const candidate = id ? { id } : {}
  if (type === 'upload' || (type === 'local' && source.uploadId)) return { type: 'local', uploadId: source.uploadId }
  if (type === 'local') return { type, path: source.path }
  if (type === 'github') return { type, url: source.url, ...candidate }
  if (type === 'tool') return { type, tool: source.tool, scope: source.scope, ...candidate }
  throw failure('INVALID_SOURCE', '请选择有效的技能来源。')
}

/** Bind every request and staged resource to this management view. */
export function createManagerApi(ctx, selection, container, signal) {
  const context = {}
  if (selection.workspaceId) context.workspaceId = selection.workspaceId
  if (selection.presetId) context.presetId = selection.presetId
  const creatorDraft = selection.workspaceId
    ? '/skill-creator 帮我创建一个技能，需求是：'
    : '/skill-creator 帮我在 DSH 个人技能目录创建一个可跨工作区使用的全局技能，需求是：'
  const uploads = new Set()
  const previews = new Set()
  const committing = new Set()
  let creating = null
  let attempt = null

  const call = async (operation, params = {}, cancellable = true, requestSignal = signal) => {
    if (cancellable) requestSignal.throwIfAborted()
    let result
    try {
      result = await ctx.connection.rpc.call(channel, operation, { ...params, ...context }, cancellable ? requestSignal : undefined)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw failure('CONNECTION_FAILED', '无法连接到技能管理器，请检查 DSH 连接后重试。')
    }
    return unwrap(result)
  }

  const cancel = async value => {
    const token = typeof value === 'string' ? value : value?.token
    if (token && !committing.has(token) && previews.delete(token)) {
      await call('cancel', { token }, false)
    } else if (value?.uploadId && uploads.delete(value.uploadId)) {
      await call('cancel', { uploadId: value.uploadId }, false)
    }
  }
  const release = resource => { void cancel(resource).catch(() => {}) }
  signal.addEventListener('abort', () => {
    for (const uploadId of uploads) release({ uploadId })
    for (const token of previews) release({ token })
  }, { once: true })

  async function upload(selected) {
    const files = []
    for (const { path, file } of selected) {
      signal.throwIfAborted()
      files.push({ path, base64: await fileBase64(file) })
    }
    signal.throwIfAborted()
    const { uploadId } = await call('upload', { files }, false)
    uploads.add(uploadId)
    if (signal.aborted) { release({ uploadId }); signal.throwIfAborted() }
    return { type: 'upload', uploadId, name: selected[0].path.split('/')[0] }
  }

  async function preview(source) {
    signal.throwIfAborted()
    const result = await call('preview', sourceFields(source), false)
    previews.add(result.token)
    if (signal.aborted) { release({ token: result.token }); signal.throwIfAborted() }
    return result
  }

  async function commit({ token, directoryId, enabled, conflict }) {
    signal.throwIfAborted()
    if (committing.has(token)) throw failure('IMPORT_IN_PROGRESS', '正在导入这个技能。')
    committing.add(token)
    try {
      const result = await call('commit', { token, directoryId, ...(enabled === undefined ? {} : { enabled }), ...(conflict ? { conflict } : {}) }, false)
      previews.delete(token)
      return result
    } finally {
      committing.delete(token)
      if (signal.aborted) release({ token })
    }
  }

  async function openCreatorDraft() {
    signal.throwIfAborted()
    const navigation = AbortSignal.any([signal, ctx.layout.beginNavigation()])
    try {
      const input = ctx.conversation.input
      if (!attempt) {
        const { workspaceId, cwd, agentPreset } = await call('prepareCreator', {}, true, navigation)
        navigation.throwIfAborted()
        if ((context.workspaceId && workspaceId !== context.workspaceId) || (!workspaceId && !cwd) || !agentPreset) {
          throw failure('UNKNOWN_TARGET', '无法确定技能创建会话的工作目录或模式。')
        }
        // No named blank, so existing conversations and drafts cannot be reused.
        const sessionId = await ctx.sessions.create({ ...(workspaceId ? { workspaceId } : { cwd }), agentPreset })
        // Once the Host returns an ID, a failed handoff can retry it instead of creating another blank.
        attempt = { sessionId, initialized: false }
      }
      navigation.throwIfAborted()
      const current = attempt
      const reference = ctx.sessions.retain(current.sessionId, { source: 'controllerOperation' })
      try {
        if (!current.initialized) {
          const result = input.requestDraftInitialization(reference.binding, { prompt: creatorDraft, whenDraftExists: 'keep' })
          if (result !== 'applied') throw failure('DRAFT_UNAVAILABLE', '未能预填技能创建草稿，请重试。')
          current.initialized = true
        }
        // The Conversation view takes its own reference and focuses the editor on desktop.
        navigation.throwIfAborted()
        ctx.uiWorkspace.openSession(current.sessionId)
      } finally {
        reference.release()
      }
      attempt = null
    } catch (error) {
      if (navigation.aborted) navigation.throwIfAborted()
      throw error
    }
  }

  return {
    list: () => call('list'),
    workspacesWithSkills: () => call('workspacesWithSkills'),
    refresh: () => call('refresh'),
    detail: id => call('detail', { id }),
    packageEntries: (id, path = '', offset = 0) => call('packageEntries', { id, path, offset }),
    packageFile: (id, path) => call('packageFile', { id, path }),
    skillEntries: (id, path = '', offset = 0) => call('skillEntries', { id, path, offset }),
    skillFile: (id, path) => call('skillFile', { id, path }),
    setPackageEnabled: (id, enabled) => call('setPackageEnabled', { id, enabled }),
    setEnabled: (id, enabled) => call('setEnabled', { id, enabled }),
    prepareRemoval: async (kind, id) => {
      const plan = await call('prepareRemoval', { kind, id })
      signal.throwIfAborted()
      return plan
    },
    commitRemoval: token => {
      signal.throwIfAborted()
      return call('commitRemoval', { token }, false)
    },
    listRemovals: () => call('listRemovals'),
    restoreRemoval: id => {
      signal.throwIfAborted()
      return call('restoreRemoval', { id }, false)
    },
    addDirectory: (path, label) => call('addDirectory', { path, ...(label ? { label } : {}) }),
    removeDirectory: id => call('removeDirectory', { id }),
    openOptions: id => call('openOptions', { id }),
    openItem: (id, kind, applicationId) => call('openItem', { id, kind, ...(applicationId === undefined ? {} : { applicationId }) }),
    candidates: source => call('candidates', sourceFields(source)),
    preview, commit, cancel,
    async pick(kind) {
      signal.throwIfAborted()
      if (kind === 'directory') {
        const path = await ctx.uiWorkspace.pickDirectory()
        return signal.aborted ? null : path
      }
      if (kind !== 'file') throw failure('INVALID_SOURCE', '请选择文件或文件夹。')
      const file = await chooseFile(container, signal)
      if (!file) return null
      const collection = fileCollection()
      collection.add(file, file.name)
      return upload(collection.files)
    },
    async dropped(transfer) {
      return upload(await collectDrop(transfer, signal))
    },
    openCreatorDraft() {
      // Success hands off the panel, so wait for unmount even if another click was queued.
      creating ??= openCreatorDraft().catch(error => {
        creating = null
        throw error
      })
      return creating
    },
  }
}
