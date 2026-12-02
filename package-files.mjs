import { constants } from 'node:fs'
import { lstat, open, opendir, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { problem } from './import-files.mjs'

const pageSize = 100
const previewBytes = 128 * 1024
const archiveReadLimit = 16 * 1024 * 1024
const names = new Intl.Collator('zh-CN', { numeric: true })
const appArchive = process.versions.electron && process.resourcesPath && path.join(process.resourcesPath, 'app.asar')
const kindRank = { directory: 0, file: 1, link: 2 }
const hiddenNames = new Set(['.ds_store', '__macosx', '.dsh-skill-family.json'])

function compareEntries(a, b) {
  const order = kindRank[a.kind] - kindRank[b.kind] || names.compare(a.name, b.name)
  if (order || a.name === b.name) return order
  return a.name < b.name ? -1 : 1
}

function safeName(name) {
  return name.length > 0 && name !== '.' && name !== '..' && !hiddenNames.has(name.toLowerCase()) && !/[\\/\u0000-\u001f\u007f]/u.test(name) &&
    (process.platform !== 'win32' || !(/[<>:"|?*]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))
}

function resourcePath(value, allowRoot) {
  if (allowRoot && value === '') return value
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4096 || /^[a-z]:/i.test(value) || !value.split('/').every(safeName)) {
    throw problem('INVALID_PACKAGE_PATH', '请选择当前资源根内的相对路径。')
  }
  return value
}

function changed() { return problem('PACKAGE_CHANGED', '技能资源的位置或内容已改变，请重新打开。') }

function checkCanonical(canonical, requested) {
  if (canonical !== requested) throw problem('PACKAGE_LINK', '不能通过符号链接浏览技能资源。')
}

function sameNode(before, after, archived) {
  // Electron assigns a new synthetic inode on each lstat in its own app.asar.
  return archived ? before.size === after.size && before.mtimeNs === after.mtimeNs : before.dev === after.dev && before.ino === after.ino
}

async function packageRoot(library, context, id, signal) {
  const snapshot = await library.list(context.cwd, context.agent)
  signal.throwIfAborted()
  const roots = new Set(snapshot.items.filter(item => item.package?.id === id).map(item => item.package.root))
  if (roots.size !== 1) throw problem('PACKAGE_NOT_FOUND', '当前技能库中找不到这个技能包。')
  const [root] = roots
  if (typeof root !== 'string' || !path.isAbsolute(root) || root === path.parse(root).root || await realpath(root) !== root) throw changed()
  return root
}

async function locate(root, relative, signal) {
  signal.throwIfAborted()
  const target = path.join(root, relative)
  const archived = Boolean(appArchive && target.startsWith(appArchive + path.sep))
  const rootStat = await lstat(root, { bigint: true })
  if (!rootStat.isDirectory()) throw changed()
  // Replacing a direct child with a link and then restoring it changes its parent's ctime.
  const ancestors = relative ? [{ path: root, stat: rootStat }] : []
  let parent = root
  for (const component of relative.split('/').slice(0, -1)) {
    signal.throwIfAborted()
    parent = path.join(parent, component)
    const stat = await lstat(parent, { bigint: true })
    if (stat.isSymbolicLink()) throw problem('PACKAGE_LINK', '不能通过符号链接浏览技能资源。')
    if (!stat.isDirectory()) throw problem('NOT_A_DIRECTORY', '所选资源不是目录。')
    ancestors.push({ path: parent, stat })
  }
  const stat = relative ? await lstat(target, { bigint: true }) : rootStat
  if (stat.isSymbolicLink()) throw problem('PACKAGE_LINK', '不能通过符号链接浏览技能资源。')
  checkCanonical(await realpath(target), target)
  return { target, stat, ancestors, archived }
}

export async function verifyResource(location, signal) {
  signal.throwIfAborted()
  const { target, stat, ancestors, archived } = location
  checkCanonical(await realpath(target), target)
  for (const before of [...ancestors, { path: target, stat }]) {
    const current = await lstat(before.path, { bigint: true })
    if (current.isSymbolicLink() || !sameNode(before.stat, current, archived) || before.stat.ctimeNs !== current.ctimeNs) throw changed()
  }
}

async function directoryPage(location, relative, offset, signal) {
  if (!location.stat.isDirectory()) throw problem('NOT_A_DIRECTORY', '所选资源不是目录。')
  // Electron patches readdir for packed directories but leaves opendir as a native disk operation.
  const source = location.archived ? await readdir(location.target, { withFileTypes: true }) : await opendir(location.target)
  const rows = []
  const keep = offset + pageSize + 1
  try {
    await verifyResource(location, signal)
  } catch (error) {
    if (!location.archived) await source.close()
    throw error
  }
  for await (const entry of source) {
    signal.throwIfAborted()
    const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : null
    if (!kind || !safeName(entry.name)) continue
    rows.push({ name: entry.name, kind })
    // Keep only the leading pages, even if this directory contains many more entries.
    if (rows.length >= Math.max(512, keep * 2)) { rows.sort(compareEntries); rows.length = keep }
  }
  rows.sort(compareEntries)
  await verifyResource(location, signal)
  const entries = await Promise.all(rows.slice(offset, offset + pageSize).map(async entry => {
    const resource = relative ? `${relative}/${entry.name}` : entry.name
    const stat = await lstat(path.join(location.target, entry.name))
    if ((entry.kind === 'file' && !stat.isFile()) || (entry.kind === 'directory' && !stat.isDirectory()) || (entry.kind === 'link' && !stat.isSymbolicLink())) throw changed()
    return entry.kind === 'file' ? { ...entry, path: resource, size: stat.size } : { ...entry, path: resource }
  }))
  await verifyResource(location, signal)
  return { path: relative, entries, nextOffset: rows.length > offset + pageSize ? offset + pageSize : null }
}

function decodeText(bytes, truncated) {
  // Distinguish common printable container headers from plain text, even for a minimal PDF or GIF.
  if (/^(%PDF-|GIF8[79]a)/.test(bytes.toString('latin1', 0, 6))) return null
  let encoding = 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
  try {
    // At the byte boundary leave any partial UTF-8 sequence or UTF-16 surrogate out of the preview.
    const content = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated })
    return /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(content) ? null : content
  } catch { return null }
}

async function filePreview(location, relative, signal) {
  if (!location.stat.isFile()) throw problem('NOT_A_FILE', '只能预览技能资源中的普通文件。')
  const size = Number(location.stat.size)
  let bytes
  if (location.archived) {
    // Electron's readFile reads ASAR bytes directly. Opening an fd can extract the file to disk.
    if (size > archiveReadLimit) throw problem('RESOURCE_TOO_LARGE', '此归档资源超过 16 MiB，无法预览。')
    const packed = await readFile(location.target, { signal })
    if (packed.length !== size) throw changed()
    await verifyResource(location, signal)
    bytes = packed.subarray(0, previewBytes)
  } else {
    bytes = await readFilePrefix(location, size, signal)
  }
  const truncated = size > bytes.length
  const content = decodeText(bytes, truncated)
  return content === null ? { path: relative, kind: 'binary', size } : { path: relative, kind: 'text', size, content, truncated }
}

async function readFilePrefix(location, size, signal) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(location.target, flags)
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || location.stat.size !== stat.size || !sameNode(location.stat, stat, false)) throw changed()
    await verifyResource(location, signal)
    const bytes = Buffer.alloc(Math.min(size, previewBytes))
    for (let read = 0; read < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, read)
      if (!bytesRead) throw changed()
      read += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (after.ctimeNs !== stat.ctimeNs || after.size !== stat.size) throw changed()
    await verifyResource(location, signal)
    return bytes
  } finally { await file.close() }
}

function browserRequest(input, directory) {
  const relative = resourcePath(directory && input.path === undefined ? '' : input.path, directory)
  const offset = input.offset === undefined ? 0 : input.offset
  if (directory && (!Number.isSafeInteger(offset) || offset < 0)) throw problem('INVALID_INPUT', '目录分页位置须为非负整数。')
  return { relative, offset }
}

function resourceError(error) {
  if (['ENOENT', 'ENOTDIR'].includes(error.code)) return problem('RESOURCE_NOT_FOUND', '技能资源不存在或已移动。')
  if (error.code === 'ELOOP') return problem('PACKAGE_LINK', '不能通过符号链接浏览技能资源。')
  if (['EACCES', 'EPERM'].includes(error.code)) return problem('RESOURCE_UNREADABLE', '主机无法读取此技能资源。')
  return error
}

export async function browsePackage(library, context, id, input, directory, signal) {
  const { relative, offset } = browserRequest(input, directory)
  try {
    const root = await packageRoot(library, context, id, signal)
    const location = await locate(root, relative, signal)
    return directory ? { ...await directoryPage(location, relative, offset, signal), root } : await filePreview(location, relative, signal)
  } catch (error) { throw resourceError(error) }
}

export async function skillResources(item, signal) {
  const source = item?.path
  const base = item?.resourceBase
  if (typeof source !== 'string' || !path.isAbsolute(source) || path.normalize(source) !== source ||
      !/\.md$/i.test(source) || (base && base.kind !== 'directory')) return null
  const root = path.dirname(source)
  const entryPath = path.basename(source)
  if (!safeName(entryPath) || (base && (typeof base.path !== 'string' || path.normalize(base.path) !== root))) return null
  try {
    const entry = await locate(root, entryPath, signal)
    if (!entry.stat.isFile()) return null
    const index = item.sourceDirectoryPath && await realpath(item.sourceDirectoryPath)
    const relativeRoot = index ? path.relative(index, root) : ''
    if (relativeRoot === '..' || relativeRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRoot)) return null
    // Flat skill entries share the index directory, even if the file itself is named SKILL.md.
    const shared = index === root
    const canBrowse = Boolean(base && /^skill\.md$/i.test(entryPath) && !shared && root !== path.parse(root).root)
    return { entry, files: { root, entryPath, canBrowse, archived: entry.archived } }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'PACKAGE_LINK', 'PACKAGE_CHANGED', 'NOT_A_DIRECTORY'].includes(error.code)) return null
    throw error
  }
}

export async function lookupSkillResources(library, context, id, signal) {
  const { items } = await library.list(context.cwd, context.agent)
  signal.throwIfAborted()
  return skillResources(items?.find(item => item.id === id), signal)
}

export async function browseSkill(library, context, id, input, directory, signal) {
  const { relative, offset } = browserRequest(input, directory)
  try {
    const resource = await lookupSkillResources(library, context, id, signal)
    if (!resource) throw problem('NO_LOCAL_FILE', '此技能没有可浏览的本地 Markdown 文件。')
    const { entry, files } = resource
    if (!files.canBrowse && (directory ? relative !== '' : relative !== files.entryPath)) {
      throw problem('RESOURCE_NOT_FOUND', '此技能只提供入口 Markdown 文件。')
    }
    if (directory && !files.canBrowse) {
      await verifyResource(entry, signal)
      const entries = offset === 0 ? [{ name: files.entryPath, kind: 'file', path: files.entryPath, size: Number(entry.stat.size) }] : []
      return { ...files, path: '', entries, nextOffset: null }
    }
    const location = relative === files.entryPath ? entry : await locate(files.root, relative, signal)
    const result = directory ? await directoryPage(location, relative, offset, signal) : await filePreview(location, relative, signal)
    await verifyResource(entry, signal)
    return directory ? { ...result, ...files } : result
  } catch (error) { throw resourceError(error) }
}
