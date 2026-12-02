import { opendir, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { deriveFamily, FAMILY_MARKER, parseFamilyMarker } from './import-family.mjs'
import { limits, parseSkillMetadata, readRegular, statOrNull } from './import-files.mjs'

const provider = 'dsh-skill-manager-directories'
const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const toolFolders = ['.agents', '.claude', '.codex', '.gemini']
const resources = new Set(['assets', 'dist', 'build', 'docs', 'documentation', 'example', 'examples', 'fixture', 'fixtures', 'node_modules', 'reference', 'references', 'sample', 'samples', 'scripts', 'template', 'templates', 'test', 'tests', '__macosx'])
const deniedInvocation = Object.freeze({ modelInvocable: false, userInvocable: false })
const issued = new WeakMap()
const appArchive = process.versions.electron && process.resourcesPath && join(process.resourcesPath, 'app.asar')
const inArchive = path => Boolean(appArchive && path.startsWith(appArchive + sep))

function contains(root, file) {
  const part = relative(root, file)
  return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}

function missing(error) {
  return ['ENOENT', 'ENOTDIR', 'FS_NOT_FOUND', 'FS_NOT_DIRECTORY'].includes(error.code)
}

// Package roots also back the owner's local file browser. The scoped DSH
// filesystem must explicitly share the same host location before we publish it.
function localAccess(ctx, { signal }) {
  const fs = ctx.get('fs')
  async function inspect(path, kind) {
    signal?.throwIfAborted()
    if (fs && fs.processPathFromHostPath(path) !== path) return
    try {
      let target, info
      if (fs) {
        info = await fs.lstat(path, {}, signal)
        if (info?.type !== kind) return
        target = await fs.resolve(path, { signal })
        if (fs.processPath(target) !== path) return
      }
      const host = await statOrNull(path)
      if (!(kind === 'directory' ? host?.isDirectory() : host?.isFile()) || await realpath(path) !== path) return
      const archived = inArchive(path)
      return { target, size: host.size, version: archived ? undefined : info?.version, ino: archived ? undefined : host.ino, dev: host.dev, ctime: host.ctimeMs }
    } catch (error) { if (!missing(error)) throw error }
  }
  async function read(path, max, prefix = false, text = false) {
    const before = await inspect(path, 'file')
    if (!before) return
    if (!prefix && before.size > max) throw new RangeError('技能文件超过读取上限。')
    let result
    if (!fs && inArchive(path)) {
      if (before.size > limits.file) throw new RangeError('技能文件超过读取上限。')
      const bytes = (await readFile(path, { signal })).subarray(0, max)
      result = text ? bytes.toString('utf8') : bytes
    } else if (!fs) {
      const { bytes } = await readRegular(path, max, prefix)
      result = text ? bytes.toString('utf8') : bytes
    } else if (text) result = await fs.readText(before.target, signal)
    else if (prefix) result = Buffer.from(await fs.readByteRange(before.target, { offset: 0, length: Math.min(before.size, max) }, signal))
    else result = Buffer.from(await fs.readBytes(before.target, signal, max))
    const after = await inspect(path, 'file')
    if (!after || ['version', 'dev', 'ino', 'size', 'ctime'].some(key => after[key] !== before[key])) throw new Error('技能文件在读取期间发生变化。')
    return result
  }
  async function directory(path, budget) {
    const location = await inspect(path, 'directory')
    if (!location) return new Map()
    if (--budget.directories < 0) throw new RangeError('技能目录数量超过发现上限。')
    // Electron supports readdir for its packaged application, but opendir goes
    // directly to the operating system and sees the archive as a regular file.
    const entries = fs ? await fs.listDir(location.target, signal) : inArchive(path) ? await readdir(path, { withFileTypes: true }) : await opendir(path)
    const kinds = new Map()
    for await (const entry of entries) {
      signal?.throwIfAborted()
      if (--budget.entries < 0) throw new RangeError('技能目录条目超过发现上限。')
      if (!entry.name || entry.name === '.' || entry.name === '..' || /[\\/\x00-\x1f\x7f]/.test(entry.name)) continue
      const kind = fs ? entry.type : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other'
      kinds.set(entry.name, kind)
    }
    return kinds
  }
  return { inspect, read, directory }
}

// The native parser is exposed through FileSystemSkillProvider.get(). Give it
// the bytes just read from the verified file so it cannot reopen a swapped path.
async function parseNative(ctx, native, locator, source, text, options) {
  const view = {
    async resolve(path) { if (path !== locator.path) throw new Error('技能入口已经改变。'); return { displayPath: path } },
    async stat() { return { type: 'file' } },
    processPath() { return locator.path },
    async readText() { return text },
  }
  const reader = new native.FileSystemSkillProvider({ get: () => view, logger: ctx.logger },
    { signal: new AbortController().signal, invalidate() {} }, { providerName: provider, includeDefaultRoots: false, watch: false })
  try {
    // 'bundled' makes the native parser bypass its filesystem; the supplied
    // bytes already came through this caller's filesystem for every source.
    const skill = await reader.get({ locator, source: 'custom' }, options)
    if (skill) return { ...skill, source }
  } finally { await reader.dispose() }
}

async function discover(ctx, root, options, native, output) {
  const access = localAccess(ctx, options)
  const sourceRoot = resolve(root.path)
  if (!isAbsolute(root.path) || dirname(sourceRoot) === sourceRoot || !await access.inspect(sourceRoot, 'directory')) return
  const budget = { directories: 1024, entries: 8192, bytes: limits.bundle }
  const cache = new Map()
  async function entries(path) {
    if (!cache.has(path)) cache.set(path, await access.directory(path, budget))
    return cache.get(path)
  }
  async function bytes(path, max, prefix = false) {
    const data = await access.read(path, max, prefix)
    budget.bytes -= data?.length ?? 0
    if (budget.bytes < 0) throw new RangeError('技能集合元数据超过读取上限。')
    return data
  }
  const folders = listing => [...listing.keys()].filter(name => listing.get(name) === 'directory').sort()
  async function memberEntries(path, listing, conventional = false) {
    const found = []
    for (const name of folders(listing)) {
      if (name.startsWith('.') || (!conventional && resources.has(name.toLowerCase()))) continue
      const file = join(path, name, 'SKILL.md')
      if (await access.inspect(file, 'file')) found.push(file)
    }
    return found
  }
  async function mixedMarkdown(path, listing) {
    for (const [name, kind] of listing) {
      if (kind !== 'file' || !name.endsWith('.md')) continue
      const data = await bytes(join(path, name), limits.header, true)
      if (!data) continue
      try { parseSkillMetadata(data.toString('utf8')); return true } catch (error) {
        if (error.code !== 'INVALID_SKILL') throw error
      }
    }
    return false
  }
  async function visit(path, depth) {
    const listing = await entries(path)
    const atRoot = path === sourceRoot
    const own = !atRoot || root.includeDirect === true
    const marked = own && listing.has(FAMILY_MARKER)
    // A single skill may also be the entry of a documented family. Only the
    // conventional skills containers can contribute members beneath this file.
    const rootSkill = listing.has('SKILL.md')
    if (rootSkill && !marked && (!own || !['skills', ...toolFolders].some(name => listing.get(name) === 'directory'))) return
    let members = [], marker, manifest, manifestBytes
    if (own) {
      if (marked) {
        marker = parseFamilyMarker((await bytes(join(path, FAMILY_MARKER), limits.file))?.toString('utf8'))
      }
      if (listing.get('package.json') === 'file') {
        manifestBytes = await bytes(join(path, 'package.json'), 128 * 1024, true)
        try { manifest = JSON.parse(manifestBytes) } catch { /* Optional display metadata. */ }
      }
      const containers = []
      if (listing.get('skills') === 'directory') containers.push(join(path, 'skills'))
      for (const tool of toolFolders) {
        if (listing.get(tool) === 'directory') containers.push(join(path, tool, 'skills'))
      }
      for (const container of containers) members.push(...await memberEntries(container, await entries(container), true))
      if (rootSkill) {
        if (!members.length && !marker) return
        members.push(join(path, 'SKILL.md'))
      }
      const packageName = typeof manifest?.name === 'string' && manifest.name.length <= 214 && npmName.test(manifest.name) ? manifest.name : null
      const readme = [...listing.keys()].find(name => /^readme\.md$/i.test(name) && listing.get(name) === 'file')
      const documentedRoot = atRoot && readme && !['skills', '.dsh', '.agents'].includes(basename(path).toLowerCase())
        && path !== homedir() && !(options.cwd && contains(path, resolve(options.cwd)))
        && await access.inspect(join(path, readme), 'file')
      if (!members.length && (!atRoot || marker || packageName || documentedRoot)) {
        if (marker || !atRoot || !await mixedMarkdown(path, listing)) members = await memberEntries(path, listing)
      }
      if (marker) {
        members = [...new Set([...members, ...marker.members.map(item => join(path, item.entry))])]
      }
      if (members.length >= 2) {
        const records = new Map()
        function add(file, data) { const key = relative(path, file).split(sep).join('/'); records.set(key, { path: key, directory: false, bytes: data }) }
        if (manifestBytes) add(join(path, 'package.json'), manifestBytes)
        if (marker) add(join(path, FAMILY_MARKER), Buffer.from(JSON.stringify(marker)))
        if (readme) {
          const file = join(path, readme), data = await bytes(file, 128 * 1024, true)
          if (data) add(file, data)
        }
        if (marker && !records.has(marker.entry) && await access.inspect(join(path, marker.entry), 'file')) add(join(path, marker.entry))
        for (const file of members) {
          if (!contains(path, file)) throw new Error('技能入口位于包根之外。')
          const header = await bytes(file, limits.header, true)
          if (header) add(file, header)
        }
        const info = deriveFamily([...records.values()], { sourceName: basename(path) })
        if (!info) return
        const hasReadme = records.has(readme)
        const originalName = marker?.catalogName
        const verifiedName = originalName === packageName || originalName === basename(path) ? originalName : undefined
        const family = { root: path, name: verifiedName || marker?.id || packageName || (hasReadme ? info.id : basename(path)),
          label: marker?.name || (hasReadme || packageName || manifest?.displayName ? info.name : basename(path)),
          description: info.description, enabled: info.enabled, markerId: marker?.id ?? null, sourceRoot }
        if (!marker) {
          const template = { version: 1, id: info.id, catalogName: family.name, name: family.label,
            description: info.description, entry: info.entry, enabled: true,
            members: info.members.map(({ name, entry }) => ({ name, entry })), source: { format: 'folder', label: basename(path) } }
          family.markerTemplate = parseFamilyMarker(JSON.stringify(template))
        }
        const candidates = []
        for (const member of info.members) {
          const file = join(path, member.entry), memberRoot = dirname(file)
          const locator = Object.freeze({ path: file, directory: memberRoot })
          const skill = await parseNative(ctx, native, locator, root.source, records.get(member.entry).bytes.toString('utf8'), options)
          if (!skill || skill.name !== member.name) throw new Error('工具包成员的原生技能说明无效。')
          const { content, ...summary } = skill
          const facts = Object.freeze({ ...family, memberRoot, memberInvocation: Object.freeze({ ...skill.invocation }) })
          issued.set(locator, { family: facts, entry: member.entry, name: skill.name, source: root.source })
          candidates.push({ ...summary, rank: root.rank, locator, family: facts, invocation: facts.enabled ? skill.invocation : deniedInvocation })
        }
        output.candidates.push(...candidates)
        return
      }
    }
    if (depth >= 5) return
    for (const name of folders(listing)) {
      if (name.startsWith('.') || resources.has(name.toLowerCase())) continue
      try { await visit(join(path, name), depth + 1) } catch (error) {
        options.signal?.throwIfAborted()
        output.complete = false
        if (budget.directories < 0 || budget.entries < 0 || budget.bytes < 0) throw error
        ctx.logger.warn(`技能包 ${join(path, name)} 无法读取：${error.message}`)
      }
    }
  }
  await visit(sourceRoot, 0)
}

export async function listFamilies(ctx, roots, options = {}, native) {
  const output = { candidates: [], complete: true }
  options.signal?.throwIfAborted()
  for (const root of roots) {
    try { await discover(ctx, root, options, native, output) } catch (error) {
      options.signal?.throwIfAborted()
      output.complete = false
      ctx.logger.warn(`技能根 ${root.path} 无法读取：${error.message}`)
    }
  }
  options.signal?.throwIfAborted()
  return output
}

export async function getFamily(ctx, candidate, options = {}, native) {
  options.signal?.throwIfAborted()
  const locator = candidate?.locator, auth = issued.get(locator)
  if (!auth) return
  const { family, name, entry, source } = auth
  if (!contains(family.sourceRoot, family.root) || !contains(family.root, locator.path) || locator.path !== join(family.root, entry) ||
      locator.directory !== dirname(locator.path) || locator.directory !== family.memberRoot) return
  const access = localAccess(ctx, options)
  if (!await access.inspect(family.sourceRoot, 'directory') || !await access.inspect(family.root, 'directory')) return
  const location = join(family.root, FAMILY_MARKER)
  const raw = await access.read(location, limits.file)
  let enabled = family.enabled
  if (raw) {
    const marker = parseFamilyMarker(raw.toString('utf8'))
    if (marker.id !== family.markerId || !marker.members.some(member => member.name === name && member.entry === entry)) return
    enabled = marker.enabled
  } else if (family.markerId) return
  let text
  try { text = await access.read(locator.path, limits.file, false, true) } catch (error) {
    if (error.code === 'FS_NOT_TEXT') return
    throw error
  }
  if (text === undefined) return
  const skill = await parseNative(ctx, native, locator, source, text, options)
  if (skill?.name === name) return enabled ? skill : { ...skill, invocation: deniedInvocation }
}
