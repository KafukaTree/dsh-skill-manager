import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { limits } from './import-limits.mjs'

export { limits }

export function problem(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details })
}

export function parseSkillMetadata(text, { invocation = false } = {}) {
  const invalid = message => problem('INVALID_SKILL', message)
  const opening = /^---\r?\n/.exec(text)
  if (!opening) throw invalid('技能说明须以 YAML 文件头开始。')
  const closing = /^---\r?$/gm
  closing.lastIndex = opening[0].length
  const end = closing.exec(text.slice(0, limits.header))
  if (!end || Buffer.byteLength(text.slice(0, end.index + end[0].length)) > limits.header) throw invalid('YAML 文件头缺少结束分隔行，或超过 256 KiB。')
  let fields
  try {
    fields = parseYaml(text.slice(opening[0].length, end.index), { logLevel: 'error' })
  } catch (cause) {
    throw invalid(`YAML 文件头无效。${cause.message.split('\n')[0]}`)
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw invalid('YAML 文件头须为一组字段。')
  if (typeof fields.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.name)) {
    throw invalid('name 须由小写字母、数字与单个连字符组成。')
  }
  if (typeof fields.description !== 'string' || !fields.description.trim()) throw invalid('请在 YAML 文件头中填写 description。')
  for (const [old, key] of [['disableModelInvocation', 'disable-model-invocation'], ['modelInvocable', 'disable-model-invocation'], ['userInvocable', 'user-invocable']]) {
    if (Object.hasOwn(fields, old)) throw invalid(`DSH 不支持 ${old} 字段，请使用 ${key}。`)
  }
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    const value = fields[key]
    if (Object.hasOwn(fields, key) && !(['string', 'boolean', 'number'].includes(typeof value) && /^(true|false|yes|no|on|off|0|1)$/i.test(String(value)))) {
      throw invalid(`${key} 须为布尔值。`)
    }
  }
  const result = { name: fields.name, description: fields.description }
  if (invocation) {
    const on = value => /^(true|yes|on|1)$/i.test(String(value))
    result.invocation = {
      modelInvocable: !on(fields['disable-model-invocation']),
      userInvocable: !Object.hasOwn(fields, 'user-invocable') || on(fields['user-invocable']),
    }
  }
  return result
}

export function checkPath(relative) {
  const parts = relative.split('/')
  if (parts.length > limits.depth || Buffer.byteLength(relative) > 2048 || parts.some(part =>
    !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 ||
    /[<>:"|?*\\\x00-\x1f\x7f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw problem('UNSAFE_PATH', `技能中的路径无效：${relative.slice(0, 140)}`)
  }
}

export function ignoredResource(relative) {
  return relative.split('/').some(part => ['.git', '.ds_store', '__macosx'].includes(part.toLowerCase()) || part.startsWith('._'))
}

export function checkSize(size, limit) {
  if (!Number.isSafeInteger(size) || size < 0 || size > limit) throw problem('SIZE_LIMIT', '技能文件的数量或大小超过导入限制。')
}

export async function statOrNull(target) {
  try {
    return await lstat(target)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

// Sources are opened by canonical path. Check the open handle as well as its
// path so a replaced file, parent link or special file cannot change a preview.
export async function readRegular(file, maxBytes, prefixOnly = false) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  const handle = await open(file, flags)
  try {
    const info = await handle.stat()
    if (!info.isFile() || await realpath(file) !== file) throw problem('UNSAFE_PATH', `请使用普通文件：${file}`)
    const current = await lstat(file)
    if (info.dev !== current.dev || info.ino !== current.ino) throw problem('SOURCE_CHANGED', '文件已变化，请重新预览。')
    if (!prefixOnly) checkSize(info.size, maxBytes)
    const size = Math.min(info.size, maxBytes)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
      if (!bytesRead) throw problem('SOURCE_CHANGED', '文件已变化，请重新预览。')
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== info.size || after.ctimeMs !== info.ctimeMs) throw problem('SOURCE_CHANGED', '文件已变化，请重新预览。')
    return { bytes, executable: Boolean(info.mode & 0o111) }
  } finally {
    await handle.close()
  }
}

// Register paths before allocating file buffers or inflating entries. Includes
// implicit parent directories and detects collisions on case-insensitive disks.
export class ImportFiles {
  nodes = new Map()
  #spellings = new Map()
  total = 0

  reserve(relative, directory, size = 0, executable = false) {
    checkPath(relative)
    checkSize(size, limits.file)
    checkSize(this.total + size, limits.bundle)
    const parts = relative.split('/')
    let prefix = ''
    for (const [index, part] of parts.entries()) {
      prefix = prefix ? `${prefix}/${part}` : part
      const last = index === parts.length - 1
      const isDirectory = !last || directory
      const key = prefix.normalize('NFC').toLowerCase()
      const old = this.nodes.get(prefix)
      if ((this.#spellings.has(key) && this.#spellings.get(key) !== prefix) || (old && (old.directory !== isDirectory || (last && old.explicit)))) {
        throw problem('UNSAFE_PATH', `技能中存在重叠的文件路径：${prefix}`)
      }
      if (!old) {
        checkSize(this.nodes.size + 1, limits.entries)
        this.#spellings.set(key, prefix)
        this.nodes.set(prefix, { path: prefix, directory: isDirectory, explicit: last, executable: last && executable })
      } else if (last) {
        old.explicit = true
      }
    }
    this.total += size
    return this.nodes.get(relative)
  }
}

export async function readFolder(root, { previous = false, metadataOnly = false, signal } = {}) {
  const files = new ImportFiles()
  async function visit(relative) {
    const directory = path.join(root, relative)
    if (await realpath(directory) !== directory) throw problem('UNSAFE_PATH', `技能中包含符号链接：${relative}`)
    for await (const item of await opendir(directory)) {
      signal?.throwIfAborted()
      const name = relative ? `${relative}/${item.name}` : item.name
      if (ignoredResource(name) && !previous) continue
      if (previous && item.name.toLowerCase() === '.git') throw problem('TARGET_OCCUPIED', '现有技能含有 Git 工作目录。')
      const absolute = path.join(root, name)
      const info = await lstat(absolute)
      if (info.isDirectory()) {
        files.reserve(name, true)
        await visit(name)
      } else if (info.isFile()) {
        const record = files.reserve(name, false, info.size)
        if (metadataOnly) {
          if (name === '.dsh-skill-family.json') record.bytes = (await readRegular(absolute, limits.file)).bytes
          else if (item.name === 'SKILL.md' || /^(readme\.md|package\.json)$/i.test(name)) record.bytes = (await readRegular(absolute, limits.header, true)).bytes
          continue
        }
        const file = await readRegular(absolute, info.size)
        if (file.bytes.length !== info.size) throw problem('SOURCE_CHANGED', '技能目录已变化，请重新预览。')
        record.bytes = file.bytes
        record.executable = file.executable
      } else {
        throw problem('UNSAFE_PATH', `技能中包含链接或特殊文件：${name}`)
      }
    }
  }
  await visit('')
  return [...files.nodes.values()]
}

export function describePackage(records, format, sourceLabel, sourcePath) {
  const flat = format === 'markdown'
  const manifest = flat ? records[0] : records.find(record => record.path === 'SKILL.md' && !record.directory)
  if (!manifest?.bytes) throw problem('INVALID_SKILL', '技能文件夹顶层缺少 SKILL.md。')
  const { name, description } = parseSkillMetadata(manifest.bytes.toString('utf8'))
  const entry = flat ? `${name}.md` : 'SKILL.md'
  const targetRelativePath = flat ? entry : `${name}/${entry}`
  checkPath(targetRelativePath)
  if (flat) manifest.path = entry
  const files = records.filter(record => !record.directory).map(record => record.path).sort()
  return { records, name, description, entry, files, format, sourceLabel, sourcePath, targetRelativePath }
}
