import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { registerAgentTool } from './agent-tool.mjs'
import { createLibrary, registerCreatorSkill } from './library.mjs'
import { managementSelection } from './management-view.mjs'
import { createImports } from './imports.mjs'
import { ImportFiles, limits, problem } from './import-files.mjs'
import { openOptions, openSkillItem } from './file-actions.mjs'
import { browsePackage, browseSkill, lookupSkillResources, skillResources } from './package-files.mjs'
import { workspacesWithSkills } from './workspace-skills.mjs'

export { Config } from './library.mjs'
export const name = 'dsh-skill-manager'
export const inject = ['connection', 'webServer', 'agents', 'workingDirectory', 'workspaceRegistry', 'sessionController', 'skills', 'tools']

const channel = '/dsh-skill-manager'
const lifetimeMs = 15 * 60 * 1000
const uploadPrefix = 'dsh-skill-manager-upload-'
const maxPending = 16

function text(value, label, max = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw problem('INVALID_INPUT', `请提供有效的${label}。`)
  }
  return value
}

function boolean(value, label) {
  if (typeof value !== 'boolean') throw problem('INVALID_INPUT', `${label}须为布尔值。`)
  return value
}

async function contextOf(ctx, input, signal) {
  const workspaceId = input.workspaceId === undefined ? undefined : text(input.workspaceId, '工作区 ID', 300)
  const workspace = workspaceId && ctx.workspaceRegistry.get(workspaceId)
  if (workspaceId && !workspace) throw problem('WORKSPACE_NOT_FOUND', '所选工作区已不存在。')
  const cwd = workspace ? workspace.path : ctx.workingDirectory.defaultDirectory
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw problem('WORKSPACE_NOT_FOUND', '主机无法确定当前工作目录。')
  const presetId = input.presetId == null ? null : text(input.presetId, '模式 ID', 300)
  const agent = await managementSelection(ctx.get?.('agentPresets'), presetId, signal, { global: !workspace })
  return { cwd, workspaceId, presetId, agent }
}

async function writableTarget(library, context, id) {
  const targets = await library.targets(context.cwd, context.agent)
  const target = targets.find(row => row.id === id)
  if (target?.writable !== true || !path.isAbsolute(target.path)) throw problem('INVALID_TARGET', '请选择当前技能库中的可写目录。')
  return target
}

function decodeUpload(files) {
  if (!Array.isArray(files) || !files.length || files.length > limits.entries) throw problem('SIZE_LIMIT', '每次可上传 1 至 1024 个文件。')
  const tree = new ImportFiles()
  const entries = []
  let total = 0
  for (const file of files) {
    const relative = text(file?.path, '文件名', 2048)
    const data = file?.base64
    const archive = files.length === 1 && !relative.includes('/') && /\.(zip|skill)$/i.test(relative)
    const maxFileBytes = archive ? limits.archive : limits.file
    if (typeof data !== 'string' || data.length > 4 * Math.ceil(maxFileBytes / 3)) {
      throw problem('SIZE_LIMIT', '单个文件上限为 16 MiB，单独上传的压缩包上限为 32 MiB。')
    }
    const bytes = Buffer.from(data, 'base64')
    if (data !== bytes.toString('base64')) throw problem('INVALID_UPLOAD', '上传内容不是有效的 Base64 数据。')
    total += bytes.length
    if (bytes.length > maxFileBytes || total > limits.bundle) throw problem('SIZE_LIMIT', '上传内容超过单个文件上限或 64 MiB 总量上限。')
    // A lone archive has its own compressed-byte limit. Its entries are checked again during expansion.
    tree.reserve(relative, false, archive ? 0 : bytes.length)
    entries.push({ relative, bytes })
  }
  const root = entries[0].relative.split('/')[0]
  if (entries.some(entry => entry.relative.split('/')[0] !== root)) throw problem('INVALID_UPLOAD', '每次请选择一个技能文件或一个完整的技能目录。')
  return { root, entries }
}

async function removeStagedDirectory(directory, identity) {
  let current
  try { current = await lstat(directory) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino) {
    await rm(directory, { recursive: true, force: true })
  }
}

async function stageUpload(files, signal) {
  const { root, entries } = decodeUpload(files)
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), uploadPrefix))
  const identity = await lstat(directory)
  try {
    for (const { relative, bytes } of entries) {
      signal.throwIfAborted()
      const file = path.join(directory, relative)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600, signal })
    }
    signal.throwIfAborted()
    return { directory, identity, path: path.join(directory, root), displayName: root }
  } catch (error) {
    await removeStagedDirectory(directory, identity)
    throw error
  }
}

async function localSource(value, cwd) {
  const raw = text(value, '本地技能路径')
  const absolute = /^~[\\/]/.test(raw) ? path.join(homedir(), raw.slice(2)) : path.resolve(cwd, raw)
  const canonical = await realpath(absolute)
  const first = path.relative(await realpath(tmpdir()), canonical).split(path.sep)[0]
  if (first.startsWith(uploadPrefix)) throw problem('INVALID_INPUT', '上传文件请通过文件选择器或拖放导入。')
  return canonical
}

function remoteSource(input, { cwd, workspaceId }, signal) {
  if (input.type === 'github') return { type: 'github', url: text(input.url, '仓库地址'), cwd, signal }
  if (input.type !== 'tool' || !['claude', 'codex', 'gemini'].includes(input.tool) || !['user', 'project'].includes(input.scope)) {
    throw problem('INVALID_INPUT', '请选择有效的工具来源和扫描范围。')
  }
  if (input.scope === 'project' && !workspaceId) throw problem('WORKSPACE_REQUIRED', '请先选择要从中导入技能的工作区。')
  return { type: 'tool', tool: input.tool, scope: input.scope, cwd, signal }
}

function failure(error) {
  const details = {}
  for (const key of ['existingPath', 'targetPath', 'backupPath', 'path', 'directoryId', 'enabled', 'memberCount', 'status']) {
    if (['string', 'boolean', 'number'].includes(typeof error?.[key])) details[key] = error[key]
  }
  return { ok: false, error: {
    code: error?.name === 'AbortError' ? 'CANCELLED' : typeof error?.code === 'string' ? error.code : 'SKILL_MANAGER_ERROR',
    message: error instanceof Error ? error.message : '技能管理操作失败。',
    details,
  } }
}

// A distinct importer for each owner peer and workspace also isolates its opaque candidate IDs.
export function createGateway(ctx, library, makeImports = createImports) {
  const scopes = new Map()
  const removalPlans = new Map()
  const lifecycle = new AbortController()
  const activeIO = new Set()
  const stagedDirectories = new Map()
  let pendingUploads = 0
  let pendingPreviews = 0

  function track(promise) {
    activeIO.add(promise)
    const done = () => activeIO.delete(promise)
    promise.then(done, done)
    return promise
  }

  async function discardUpload(upload) {
    // Only directories returned by our own mkdtemp calls are eligible for recursive removal.
    const identity = stagedDirectories.get(upload.directory)
    if (identity) {
      await removeStagedDirectory(upload.directory, identity)
      stagedDirectories.delete(upload.directory)
    }
  }

  async function releaseUpload(scope, id) {
    const upload = scope.uploads.get(id)
    if (!upload) return
    scope.uploads.delete(id)
    upload.released = true
    if (!upload.readers) await discardUpload(upload)
  }

  function lookupScope(peer, context, create) {
    const key = JSON.stringify([peer.id, context.workspaceId, context.cwd, context.presetId])
    let scope = scopes.get(key)
    if (!scope && create) {
      if (scopes.size >= 64) throw problem('BUSY', '打开的导入窗口过多，请稍后重试。')
      scope = { imports: makeImports(), uploads: new Map(), previews: new Map(), active: 0 }
      scopes.set(key, scope)
    }
    if (!scope) throw problem('PREVIEW_EXPIRED', '导入已过期，请重新预览。')
    scope.lastUsed = Date.now()
    return scope
  }

  async function sweep() {
    const now = Date.now()
    for (const [token, plan] of removalPlans) if (plan.expires <= now || plan.peerSignal.aborted) removalPlans.delete(token)
    for (const [key, scope] of scopes) {
      if (scope.active) continue
      for (const [id, upload] of scope.uploads) {
        if (upload.expires > now) continue
        await releaseUpload(scope, id)
      }
      for (const [token, record] of scope.previews) {
        if (record.expires > now || record.saving) continue
        scope.previews.delete(token)
        await scope.imports.commit({ token, conflict: 'cancel' }).catch(() => {})
      }
      if (!scope.active && scope.lastUsed + lifetimeMs <= now && !scope.uploads.size && !scope.previews.size) {
        scopes.delete(key)
        scope.imports.dispose()
      }
    }
  }

  async function upload(scope, input, signal) {
    if (stagedDirectories.size + pendingUploads >= maxPending) throw problem('BUSY', '待处理的上传过多，请先完成或关闭已有导入。')
    pendingUploads++
    try {
      const staged = await stageUpload(input.files, signal)
      stagedDirectories.set(staged.directory, staged.identity)
      if (signal.aborted) {
        await discardUpload(staged)
        signal.throwIfAborted()
      }
      const uploadId = randomUUID()
      scope.uploads.set(uploadId, { ...staged, readers: 0, expires: Date.now() + lifetimeMs })
      return { uploadId }
    } finally {
      pendingUploads--
    }
  }

  async function preview(scope, input, context, signal) {
    let count = pendingPreviews
    for (const current of scopes.values()) {
      for (const record of current.previews.values()) if (!record.receipt && record.expires > Date.now()) count++
    }
    if (count >= maxPending) throw problem('BUSY', '待确认的预览过多，请先完成或关闭已有预览。')
    pendingPreviews++
    let staged
    try {
      let source
      if (input.type === 'local' || input.type === 'upload') {
        if (input.type === 'upload' || input.uploadId !== undefined) {
          const id = text(input.uploadId, '上传凭据', 128)
          const uploaded = scope.uploads.get(id)
          if (!uploaded || uploaded.expires <= Date.now()) {
            await releaseUpload(scope, id)
            throw problem('PREVIEW_EXPIRED', '上传已过期，请重新选择文件。')
          }
          staged = uploaded
          staged.readers++
        }
        source = { type: 'local', path: staged?.path ?? await localSource(input.path, context.cwd), cwd: context.cwd, signal }
      } else {
        source = { ...remoteSource(input, context, signal), id: text(input.id, '候选技能 ID') }
      }
      const result = await scope.imports.preview(source)
      if (signal.aborted) {
        await scope.imports.commit({ token: result.token, conflict: 'cancel' })
        signal.throwIfAborted()
      }
      scope.previews.set(result.token, { expires: Date.now() + lifetimeMs, displayName: staged?.displayName, family: result.kind === 'family' })
      return staged ? { ...result, sourcePath: staged.displayName } : result
    } finally {
      pendingPreviews--
      if (staged) {
        staged.readers--
        if (staged.released && !staged.readers) await discardUpload(staged)
      }
    }
  }

  async function commit(scope, input, context, signal) {
    const token = text(input.token, '预览凭据', 128)
    const record = scope.previews.get(token)
    if (!record || record.expires <= Date.now()) throw problem('PREVIEW_EXPIRED', '预览已过期，请重新选择技能。')
    const directoryId = text(input.directoryId, '目标目录 ID')
    const enabled = input.enabled === undefined ? (record.family ? undefined : true) : boolean(input.enabled, '启用状态')
    if (input.conflict !== undefined && input.conflict !== 'replace') throw problem('INVALID_INPUT', '无效的同名文件处理方式。')
    if (record.saving) throw problem('BUSY', '此技能正在保存，请稍后。')
    if (record.receipt && (directoryId !== record.receipt.directoryId || enabled !== record.requestedEnabled)) {
      throw problem('ALREADY_SAVED', '本次导入已写入原目标目录，请使用原选项重试。')
    }
    record.saving = true
    try {
      if (!record.receipt) {
        const directory = await writableTarget(library, context, directoryId)
        signal.throwIfAborted()
        const options = { token, directory, conflict: input.conflict }
        if (record.family && enabled !== undefined) options.enabled = enabled
        const saved = await track(scope.imports.commit(options))
        record.receipt = record.displayName ? { ...saved, sourcePath: record.displayName } : saved
        record.requestedEnabled = enabled
        record.expires = Date.now() + lifetimeMs
      }
      if (!record.registered) {
        try {
          const snapshot = await library.imported(context.cwd, record.receipt, record.family ? undefined : enabled, context.agent)
          const warnings = [record.receipt.warning, ...(snapshot?.warnings ?? [])].filter(Boolean)
          if (record.family) {
            const pkg = snapshot?.importedPackage
            const items = new Map(snapshot?.importedItems?.map(item => [item.name, item]))
            const members = record.receipt.members.map(member => {
              const item = items.get(member.name)
              if (!pkg?.id || item?.package?.id !== pkg.id || typeof item.enabled !== 'boolean') throw new Error('部分成员的登记仍待完成。')
              return { ...member, id: item.id, enabled: item.enabled }
            })
            const actualEnabled = pkg.enabled ?? record.receipt.family.enabled
            Object.assign(record.receipt, { enabled: actualEnabled, members, memberCount: members.length, package: pkg,
              family: { ...record.receipt.family, enabled: actualEnabled, members } })
          } else {
            const item = snapshot?.importedItem ?? snapshot?.items?.find(row => row.directoryId === directoryId && row.path === record.receipt.path)
            record.receipt.enabled = item?.enabled ?? enabled
          }
          if (warnings.length) record.receipt.warning = [...new Set(warnings)].join(' ')
          record.registered = true
        } catch (error) {
          const savedPath = record.receipt.familyRoot ?? record.receipt.path
          throw problem('REGISTRATION_FAILED', `文件已保存至 ${savedPath}。请重试以完成登记。${error.message}`, {
            path: savedPath, directoryId, enabled: record.receipt.enabled ?? enabled, memberCount: record.receipt.members?.length,
          })
        }
      }
      return record.receipt
    } finally {
      record.saving = false
    }
  }

  async function cancel(scope, input) {
    if (input.uploadId !== undefined) {
      const id = text(input.uploadId, '上传凭据', 128)
      await releaseUpload(scope, id)
    } else {
      const token = text(input.token, '预览凭据', 128)
      const record = scope.previews.get(token)
      if (record?.saving) throw problem('BUSY', '此技能正在保存。')
      if (record) {
        await scope.imports.commit({ token, conflict: 'cancel' })
        scope.previews.delete(token)
      }
    }
    return { cancelled: true }
  }

  function removalScope(peer, context) {
    return JSON.stringify([peer.id, context.workspaceId, context.cwd, context.presetId])
  }

  async function prepareRemoval(input, context, peer, signal) {
    const { kind } = input
    if (kind !== 'skill' && kind !== 'package') throw problem('INVALID_INPUT', '请选择技能或工具包。')
    const id = text(input.id, '移除目标 ID')
    const plan = await library.prepareRemoval(context.cwd, kind, id, context.agent, signal)
    signal.throwIfAborted()
    const owner = removalScope(peer, context)
    // The workspace view presents one confirmation at a time.
    for (const [token, pending] of removalPlans) {
      if (pending.expires <= Date.now() || pending.peerSignal.aborted || pending.owner === owner) removalPlans.delete(token)
    }
    if (removalPlans.size >= maxPending) throw problem('BUSY', '待确认的移除请求过多，请稍后重试。')
    const token = randomUUID()
    removalPlans.set(token, { owner, plan, peerSignal: peer.signal, expires: Date.now() + lifetimeMs })
    const { name, path, scope, members } = plan
    return { token, kind, id, name, path, scope, ...(members && { members, memberCount: members.length }) }
  }

  async function dispatch(operation, input, signal, peer) {
    if (peer?.principal?.kind !== 'owner' || !peer.id) throw problem('FORBIDDEN', '仅主机所有者可管理技能。')
    signal = AbortSignal.any([signal, peer.signal, lifecycle.signal])
    signal.throwIfAborted()
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem('INVALID_INPUT', '请求参数无效。')
    if (operation === 'workspacesWithSkills') return workspacesWithSkills(ctx, signal)
    const context = await contextOf(ctx, input, signal)
    signal.throwIfAborted()
    const { cwd, agent } = context
    switch (operation) {
      case 'list': return library.list(cwd, agent)
      case 'refresh': return library.refresh(cwd, agent)
      case 'detail': {
        const item = await library.detail(cwd, text(input.id, '技能 ID'), agent)
        const resource = await skillResources(item, signal)
        return { ...item, files: resource?.files ?? null }
      }
      case 'packageEntries':
      case 'packageFile': return browsePackage(library, context, text(input.id, '技能包 ID'), input, operation === 'packageEntries', signal)
      case 'skillEntries':
      case 'skillFile': return browseSkill(library, context, text(input.id, '技能 ID'), input, operation === 'skillEntries', signal)
      case 'prepareRemoval': return prepareRemoval(input, context, peer, signal)
      case 'commitRemoval': {
        const token = text(input.token, '移除确认凭据', 128)
        const pending = removalPlans.get(token)
        if (!pending || pending.expires <= Date.now() || pending.peerSignal.aborted || pending.owner !== removalScope(peer, context)) {
          throw problem('REMOVAL_EXPIRED', '移除确认已过期，请重新打开确认窗口。')
        }
        removalPlans.delete(token)
        return track(library.commitRemoval(cwd, pending.plan, agent, signal))
      }
      case 'listRemovals': return library.listRemovals(cwd, agent, signal)
      case 'restoreRemoval': return track(library.restoreRemoval(cwd, text(input.id, '恢复编号', 128), agent, signal))
      case 'setPackageEnabled': return library.setPackageEnabled(cwd, text(input.id, '技能包 ID'), boolean(input.enabled, '启用状态'), agent)
      case 'setEnabled': return library.setEnabled(cwd, text(input.id, '技能 ID'), boolean(input.enabled, '启用状态'), agent)
      case 'addDirectory': return library.addDirectory(cwd, text(input.path, '目录路径'), input.label === undefined ? undefined : text(input.label, '目录名称', 200), agent)
      case 'removeDirectory': return library.removeDirectory(cwd, text(input.id, '目录 ID'), agent)
      case 'targets': return library.targets(cwd, agent)
      case 'openOptions': {
        const resource = await lookupSkillResources(library, context, text(input.id, '技能 ID'), signal)
        return openOptions(ctx.sessionController, resource, signal)
      }
      case 'openItem': {
        const { kind } = input
        if (kind !== 'file' && kind !== 'directory') throw problem('INVALID_INPUT', '请选择打开说明文件或所在目录。')
        const applicationId = input.applicationId === undefined ? undefined : text(input.applicationId, '应用 ID')
        if (kind === 'directory' && applicationId !== undefined) throw problem('INVALID_INPUT', '显示所在位置由系统文件管理器处理。')
        const resource = await lookupSkillResources(library, context, text(input.id, '技能 ID'), signal)
        return openSkillItem(ctx.sessionController, resource, kind, applicationId, signal)
      }
      case 'prepareCreator': {
        const info = await stat(cwd).catch(error => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
          throw error
        })
        if (!info?.isDirectory()) throw problem('WORKSPACE_NOT_FOUND', '新会话工作目录不存在。')
        return { cwd, workspaceId: context.workspaceId, agentPreset: await library.creatorPreset(cwd, agent) }
      }
    }
    const createsScope = ['candidates', 'upload', 'preview'].includes(operation)
    if (!createsScope && operation !== 'cancel' && operation !== 'commit') throw problem('UNKNOWN_OPERATION', '此技能管理操作不存在。')
    const scope = lookupScope(peer, context, createsScope)
    scope.active++
    try {
      switch (operation) {
        case 'candidates': return await track(scope.imports.candidates(remoteSource(input, context, signal)))
        case 'upload': return await track(upload(scope, input, signal))
        case 'preview': return await track(preview(scope, input, context, signal))
        case 'commit': return await commit(scope, input, context, signal)
        case 'cancel': return await track(cancel(scope, input))
      }
    } finally {
      scope.active--
      scope.lastUsed = Date.now()
    }
  }

  const timer = setInterval(() => { track(sweep()).catch(error => ctx.logger?.warn?.('技能导入暂存清理失败', error)) }, 30_000)
  timer.unref()
  return {
    handle: (operation, input, signal, peer) => dispatch(operation, input, signal, peer).then(value => ({ ok: true, value }), failure),
    async dispose() {
      lifecycle.abort()
      clearInterval(timer)
      // Configuration registration may itself trigger a Cordis reload. Only wait for source/target I/O here.
      await Promise.allSettled([...activeIO])
      removalPlans.clear()
      for (const scope of scopes.values()) scope.imports.dispose()
      scopes.clear()
      await Promise.all([...stagedDirectories.keys()].map(directory => discardUpload({ directory })))
    },
  }
}

export function apply(ctx, config) {
  registerCreatorSkill(ctx)
  const library = createLibrary(ctx, config)
  registerAgentTool(ctx, library)
  const gateway = createGateway(ctx, library)
  ctx.effect(() => () => gateway.dispose(), 'skill manager import staging')
  // The built-in Typert Gateway owns the sole /api interceptor in DSH 0.2.3-alpha.3.
  ctx.connection.rpc.handle(channel, gateway.handle)
}
