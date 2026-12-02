import { randomUUID } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { readArchive } from './import-archive.mjs'
import { commitPackage } from './import-commit.mjs'
import { deriveFamily, describeLocalPackage, FAMILY_MARKER } from './import-family.mjs'
import { checkSize, describePackage, limits, parseSkillMetadata, problem, readFolder, readRegular, statOrNull } from './import-files.mjs'
import { githubCandidates, githubPreview, githubSource } from './import-github.mjs'

const sources = { claude: ['Claude Code', '.claude'], codex: ['Codex', '.agents'], gemini: ['Gemini CLI', '.gemini'] }
const lifetime = 15 * 60 * 1000

async function sourceFor(request, home) {
  if (request.type === 'github') return githubSource(request.url)
  if (request.type !== 'tool' || !Object.hasOwn(sources, request.tool) || !['user', 'project'].includes(request.scope)) {
    throw problem('INVALID_SOURCE', '请选择工具和目录范围。')
  }
  let base = home
  if (request.scope === 'project') {
    if (typeof request.cwd !== 'string' || !path.isAbsolute(request.cwd)) throw problem('INVALID_SOURCE', '请在当前项目的会话中选择项目范围。')
    const cwd = await realpath(request.cwd)
    if (!(await lstat(cwd)).isDirectory()) throw problem('INVALID_SOURCE', '工作区目录不可用。')
    base = cwd
    for (let candidate = cwd; ; candidate = path.dirname(candidate)) {
      if (await statOrNull(path.join(candidate, '.git'))) { base = candidate; break }
      if (path.dirname(candidate) === candidate) break
    }
  }
  const [label, config] = sources[request.tool]
  const root = path.join(base, config, 'skills')
  return { key: JSON.stringify([request.tool, request.scope, root]), label, root }
}

async function toolCandidates(source, signal) {
  const result = { choices: [], warnings: [], sourceLabel: source.label, sourcePath: source.root }
  let directory
  try { directory = await opendir(source.root) } catch (error) {
    if (error.code === 'ENOENT') return result
    throw error
  }
  let seen = 0
  for await (const item of directory) {
    checkSize(++seen, limits.rootEntries)
    signal.throwIfAborted()
    if (item.name.startsWith('.') || (!item.isDirectory() && !item.isSymbolicLink() && !/\.md$/i.test(item.name))) continue
    const display = path.join(source.root, item.name)
    try {
      const actual = await realpath(display), stat = await lstat(actual)
      const folder = stat.isDirectory()
      if (!folder && (!stat.isFile() || !/\.md$/i.test(item.name))) continue
      const instructionPath = folder ? path.join(actual, 'SKILL.md') : actual
      const entry = await statOrNull(instructionPath)
      if (folder && (!entry || await statOrNull(path.join(actual, FAMILY_MARKER)))) {
        const records = await readFolder(actual, { metadataOnly: true, signal })
        const family = deriveFamily(records, { sourceName: item.name })
        if (family) {
          const members = family.members.map(({ name, entry }) => [name, entry])
          result.choices.push({ kind: 'family', name: family.name, description: family.description, idOnDisk: family.id, members,
            memberCount: members.length, path: display, actual, instructionPath: path.join(actual, family.entry), format: 'folder' })
          continue
        }
      }
      if (!entry) continue
      if (!entry.isFile()) throw problem('UNSAFE_PATH', '说明文件须为普通文件。')
      const info = parseSkillMetadata((await readRegular(instructionPath, limits.header, true)).bytes.toString('utf8'))
      result.choices.push({ ...info, path: display, actual, instructionPath, format: folder ? 'folder' : 'markdown' })
    } catch (error) {
      result.warnings.push(`${item.name}：${error.message}`)
    }
  }
  result.choices.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return result
}

async function fromDisk(display, sourceLabel, expected, signal) {
  const actual = await realpath(display)
  if (expected && actual !== expected.actual) throw problem('SOURCE_CHANGED', '工具中的技能位置已变化，请重新查看。')
  const info = await lstat(actual)
  let records, format
  if (info.isDirectory()) {
    format = 'folder'
    records = await readFolder(actual, { signal })
  } else if (info.isFile() && /\.md$/i.test(display)) {
    format = 'markdown'
    records = [{ ...(await readRegular(actual, limits.file)), directory: false }]
  } else if (info.isFile() && /\.(zip|skill)$/i.test(display) && !expected) {
    format = 'archive'
    records = await readArchive((await readRegular(actual, limits.archive)).bytes, signal)
  } else {
    throw problem('INVALID_SOURCE', '请选择 Markdown 文件、技能文件夹或 .zip / .skill 压缩包。')
  }
  signal.throwIfAborted()
  const snapshot = expected && expected.kind !== 'family' ? describePackage(records, format, sourceLabel, display) : describeLocalPackage(records, format, sourceLabel, display)
  if (expected && (snapshot.name !== expected.name || format !== expected.format)) throw problem('SOURCE_CHANGED', '候选技能已经变化，请重新查看。')
  if (expected?.kind === 'family' && (snapshot.family?.id !== expected.idOnDisk || JSON.stringify(snapshot.members.map(({ name, entry }) => [name, entry])) !== JSON.stringify(expected.members))) throw problem('SOURCE_CHANGED', '工具包成员或归属已经变化，请重新查看。')
  return snapshot
}

function prune(cache) {
  const now = Date.now()
  for (const [key, item] of cache) if (!item.busy && item.expires <= now) cache.delete(key)
}

function remember(cache, key, value, maxCount, maxBytes) {
  prune(cache)
  let bytes = value.size
  for (const item of cache.values()) bytes += item.size
  for (const [oldKey, old] of cache) {
    if (cache.size < maxCount && bytes <= maxBytes) break
    if (old.busy) continue
    cache.delete(oldKey)
    bytes -= old.size
  }
  if (bytes > maxBytes || cache.size >= maxCount) throw problem('IMPORT_BUSY', '仍有技能正在导入，请稍后再预览。')
  cache.set(key, { ...value, expires: Date.now() + lifetime })
}

export function createImports({ home = homedir(), fetch = globalThis.fetch } = {}) {
  const scans = new Map(), previews = new Map(), lifecycle = new AbortController()
  const signalFor = signal => signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal

  async function candidates(request) {
    const signal = signalFor(request.signal)
    signal.throwIfAborted()
    const source = await sourceFor(request, home)
    const found = request.type === 'github' ? await githubCandidates(source, fetch, signal) : await toolCandidates(source, signal)
    signal.throwIfAborted()
    const group = randomUUID()
    const items = found.choices.map(({ name, description, path, format, instructionPath, kind, memberCount }, index) => ({
      id: `${group}.${index}`, name, description, path, format, ...(instructionPath && { instructionPath }),
      ...(kind === 'family' && { kind, memberCount }),
    }))
    // One tree is shared by every candidate in this scan.
    const size = (found.choices[0]?.entries?.length || 0) * 256 + found.choices.reduce((sum, item) => sum + (item.bytes?.length || 0), 0)
    remember(scans, group, { key: source.key, choices: found.choices, size }, 16, 96 * 1024 ** 2)
    return { items, sourcePath: found.sourcePath, sourceLabel: found.sourceLabel, warnings: found.warnings }
  }

  async function preview(request) {
    const signal = signalFor(request.signal)
    signal.throwIfAborted()
    let snapshot
    if (request.type === 'local') {
      if (typeof request.path !== 'string' || !request.path || request.path.includes('\0')) throw problem('INVALID_SOURCE', '请选择需要导入的文件或文件夹。')
      let local = request.path
      if (local.startsWith('~/')) local = path.join(home, local.slice(2))
      if (!path.isAbsolute(local)) {
        if (typeof request.cwd !== 'string' || !path.isAbsolute(request.cwd)) throw problem('INVALID_SOURCE', '本地来源需要绝对路径或当前项目目录。')
        local = path.resolve(request.cwd, local)
      }
      snapshot = await fromDisk(local, path.basename(local), null, signal)
    } else {
      const source = await sourceFor(request, home)
      let id = request.id
      if (!id) {
        const { items } = await candidates(request)
        const options = request.path ? items.filter(item => item.path === request.path) : items
        if (options.length !== 1) throw problem('CHOOSE_SKILL', '请先选择一项可用技能。')
        id = options[0].id
      }
      prune(scans)
      const match = typeof id === 'string' && /^([a-f\d-]{36})\.(0|[1-9]\d*)$/.exec(id)
      const scan = match && scans.get(match[1])
      const item = scan?.key === source.key && scan.choices[Number(match[2])]
      if (!item) throw problem('CANDIDATE_EXPIRED', '候选已失效或来源已变化，请重新查看技能。')
      snapshot = request.type === 'github' ? await githubPreview(source, item, fetch, signal) : await fromDisk(item.path, `${source.label} · ${item.name}`, item, signal)
    }
    signal.throwIfAborted()
    const token = randomUUID()
    const { records, ...view } = snapshot
    const size = records.reduce((sum, file) => sum + (file.bytes?.length || 0), 0)
    remember(previews, token, { snapshot, size, busy: false }, 128, 128 * 1024 ** 2)
    return structuredClone({ ...view, token })
  }

  async function commit({ token, directory, conflict, enabled } = {}) {
    prune(previews)
    const state = previews.get(token)
    if (!state) throw problem('PREVIEW_EXPIRED', '本次预览已失效，请重新预览后导入。')
    if (state.busy) throw problem('IMPORT_BUSY', '该项导入正在进行，请稍后重试。')
    if (conflict !== undefined && !['replace', 'cancel'].includes(conflict)) throw problem('INVALID_CONFLICT', '请选择有效的冲突处理方式。')
    if (conflict === 'cancel') {
      previews.delete(token)
      return { cancelled: true }
    }
    if (state.receipt) {
      if (state.receipt.directoryId !== directory?.id || state.root !== directory?.path) throw problem('PREVIEW_EXPIRED', '此预览已保存到其他目录，请重新预览。')
      if (state.receipt.family && enabled !== undefined && enabled !== state.receipt.enabled) throw problem('ALREADY_SAVED', '本次工具包已按原选项保存。')
      return structuredClone(state.receipt)
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') throw problem('INVALID_INPUT', '启用状态须为布尔值。')
    state.busy = true
    try {
      const receipt = await commitPackage(state.snapshot, state, directory, conflict === 'replace', enabled)
      state.receipt = receipt
      state.root = directory.path
      state.snapshot = undefined
      state.size = 0
      return structuredClone(receipt)
    } finally {
      state.busy = false
      state.expires = Date.now() + lifetime
    }
  }

  function dispose() { lifecycle.abort(); scans.clear(); previews.clear() }
  return { candidates, preview, commit, dispose }
}
