import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, parseDocument } from 'yaml'
import { checkPath, describePackage, limits, parseSkillMetadata, problem } from './import-files.mjs'

export const FAMILY_MARKER = '.dsh-skill-family.json'
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const attachments = new Set(['assets', 'docs', 'documentation', 'example', 'examples', 'fixture', 'fixtures', 'node_modules', 'reference', 'references', 'sample', 'samples', 'scripts', 'template', 'templates', 'test', 'tests'])
const containers = new Set(['skills', '.agents', '.claude', '.codex', '.gemini'])
const invalid = message => problem('INVALID_FAMILY', message)

function label(value, max = 240) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : ''
}

function checkMembers(members) {
  if (!Array.isArray(members) || members.length < 2 || members.length > limits.entries) throw invalid('工具包需要至少两个独立的技能成员。')
  const names = new Set(), paths = new Set()
  for (const member of members) {
    if (!member || typeof member.name !== 'string' || !namePattern.test(member.name) || typeof member.entry !== 'string') throw invalid('工具包成员的名称或入口无效。')
    checkPath(member.entry)
    if (!member.entry.endsWith('/SKILL.md') && member.entry !== 'SKILL.md') throw invalid('工具包成员须提供 SKILL.md 入口。')
    const key = member.entry.normalize('NFC').toLowerCase()
    if (names.has(member.name) || paths.has(key)) throw invalid(`工具包中存在重复的技能名称或入口：${member.name}`)
    names.add(member.name); paths.add(key)
  }
}

/** Parse a persisted membership list. Paths are always relative to the family directory. */
export function parseFamilyMarker(text) {
  let data
  try { data = JSON.parse(text) } catch { throw invalid(`无法解析工具包归属文件 ${FAMILY_MARKER}。`) }
  if (!data || data.version !== 1 || typeof data.id !== 'string' || !namePattern.test(data.id) || data.id.length > 128 ||
    !label(data.name) || !label(data.description, 8192) || typeof data.entry !== 'string' || typeof data.enabled !== 'boolean' ||
    !['folder', 'archive'].includes(data.source?.format) || !label(data.source?.label, 255) || /[\\/]/.test(data.source.label)) {
    throw invalid(`工具包归属文件 ${FAMILY_MARKER} 的版本或字段无效。`)
  }
  checkPath(data.id)
  checkPath(data.entry)
  if (!/\.md$/i.test(data.entry)) throw invalid('工具包的介绍入口须为 Markdown 文件。')
  checkMembers(data.members)
  return data
}

function memberRecords(files, rootSkill) {
  const selected = []
  // A package can contain examples and even complete ancillary tools elsewhere
  // (for example automations/*/skills). A declared conventional root owns the
  // callable members, while the rest still travels in the package.
  const explicitRoot = /^(?:skills|\.(?:claude|agents|codex|gemini)\/skills)\/[^/]+\/SKILL\.md$/
  const hasSkillRoot = files.some(item => !item.directory && explicitRoot.test(item.path))
  for (const record of files) {
    const parts = record.path.split('/')
    if (record.directory || parts.at(-1) !== 'SKILL.md') continue
    const folders = parts.slice(0, -1)
    if ((rootSkill || hasSkillRoot) && folders.length && !explicitRoot.test(record.path)) continue
    if (!explicitRoot.test(record.path) && folders.some(folder => attachments.has(folder.toLowerCase()) || (folder.startsWith('.') && !containers.has(folder)))) continue
    selected.push(record)
  }
  selected.sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : 1))
  const roots = [], members = []
  for (const item of selected) {
    if (roots.some(root => item.path.startsWith(root))) continue
    // A root SKILL.md can explicitly ship child skills under skills/. Inside
    // every other established skill, nested SKILL.md files are its resources.
    if (item.path !== 'SKILL.md') roots.push(item.path.slice(0, -'SKILL.md'.length))
    members.push(item)
  }
  return members
}

function readText(record, max = 128 * 1024) {
  return Buffer.isBuffer(record?.bytes) ? record.bytes.toString('utf8', 0, max) : ''
}

function summaryText(text) {
  const lines = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').split(/\r?\n/)
  const title = lines.find(line => /^#\s+\S/.test(line))?.replace(/^#\s+/, '').trim()
  const afterTitle = title ? lines.slice(lines.findIndex(line => /^#\s+\S/.test(line)) + 1) : lines
  const paragraph = afterTitle.find(line => /^[\p{L}\p{N}]/u.test(line.trim()))
  return { title: label(title), description: label(paragraph?.trim().slice(0, 600), 600) }
}

function familyId(value) {
  const slug = value.normalize('NFKD').toLowerCase().replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 128).replace(/-$/, '')
  if (slug && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug)) return slug
  return `family-${createHash('sha256').update(value.normalize('NFC')).digest('hex').slice(0, 12)}`
}

/** Inspect a local package without executing its scripts or following manifests outside the root. */
export function deriveFamily(records, { sourceName = 'skills' } = {}) {
  const listing = new Map(records.map(record => [record.path, record]))
  const reserved = records.filter(record => record.path.normalize('NFC').toLowerCase() === FAMILY_MARKER)
  if (reserved.length && (reserved.length !== 1 || reserved[0].path !== FAMILY_MARKER || reserved[0].directory)) throw invalid(`工具包中已占用归属文件名 ${FAMILY_MARKER}。`)
  const marker = reserved.length ? parseFamilyMarker(readText(reserved[0], limits.file)) : null
  const logical = memberRecords(records, listing.has('SKILL.md'))
  if (!marker && logical.length < 2) return null
  // An explicit persisted marker can identify a member under a documentation
  // folder. Still require every independently discovered member to be listed.
  if (marker && logical.some(record => !marker.members.some(member => member.entry === record.path))) throw invalid('归属文件遗漏了工具包中的技能，请核对成员清单。')
  const entries = marker?.members.map(member => member.entry) ?? logical.map(record => record.path)
  const members = entries.map((entry, index) => {
    const record = listing.get(entry)
    if (!record || record.directory || !Buffer.isBuffer(record.bytes)) throw invalid(`工具包中缺少成员说明：${entry}`)
    const info = parseSkillMetadata(record.bytes.toString('utf8'), { invocation: true })
    if (marker && info.name !== marker.members[index].name) throw invalid(`归属文件中的成员名称与 YAML 不一致：${entry}`)
    return { ...info, entry }
  })
  checkMembers(members)
  const readme = records.find(record => !record.directory && /^readme\.md$/i.test(record.path))
  const summary = summaryText(readText(readme))
  let manifest
  try { manifest = JSON.parse(readText(listing.get('package.json'))) } catch { /* An npm manifest is optional in a skill collection. */ }
  const origin = label(path.basename(sourceName).replace(/\.(skill|zip)$/i, '')) || 'skills'
  const entry = marker?.entry ?? readme?.path ?? members[0].entry
  if (!listing.has(entry) || listing.get(entry).directory) throw invalid(`工具包介绍文件已不存在：${entry}`)
  return {
    id: marker?.id ?? familyId(label(manifest?.name) || (summary.title && !/^(skills?|toolkit|readme|overview|工具包|技能)$/i.test(summary.title) ? summary.title : origin)),
    name: marker?.name ?? (label(manifest?.displayName) || summary.title || label(manifest?.name) || origin),
    description: marker?.description ?? (label(manifest?.description, 8192) || summary.description || `${members.length} 个技能：${members.map(member => member.name).join('、').slice(0, 400)}`),
    entry, enabled: marker?.enabled ?? true, members,
  }
}

export function markerBytes(snapshot, enabled = snapshot.family.enabled) {
  const { family } = snapshot
  const current = snapshot.records.find(record => record.path === FAMILY_MARKER)
  if (current) {
    const data = parseFamilyMarker(readText(current, limits.file))
    if (data.enabled === enabled) return current.bytes
    return Buffer.from(`${JSON.stringify({ ...data, enabled }, null, 2)}\n`)
  }
  const data = { version: 1, id: family.id, name: family.name, description: family.description, entry: family.entry, enabled,
    members: family.members.map(({ name, entry }) => ({ name, entry })),
    source: { format: snapshot.format, label: path.basename(snapshot.sourcePath) } }
  parseFamilyMarker(JSON.stringify(data))
  return Buffer.from(`${JSON.stringify(data, null, 2)}\n`)
}

export function describeLocalPackage(records, format, sourceLabel, sourcePath) {
  if (format === 'markdown') return describePackage(records, format, sourceLabel, sourcePath)
  let sourceName = path.basename(sourcePath).replace(/\.(zip|skill)$/i, '')
  const roots = records.filter(record => !record.path.includes('/'))
  if (roots.length === 1 && roots[0].directory) {
    const wrapper = roots[0].path
    const child = name => records.some(item => item.path === `${wrapper}/${name}`)
    const wrapsPackage = child('SKILL.md') || child(FAMILY_MARKER)
    // Preserve structural directories such as skills/. An extracted outer
    // folder often wraps the actual project exactly as a downloaded ZIP does.
    const hasWrapper = format === 'archive' || wrapper === sourceName || child('package.json') || child('skills') || records.some(item => item.path.toLowerCase() === `${wrapper.toLowerCase()}/readme.md`)
    if (wrapsPackage || (!containers.has(wrapper.toLowerCase()) && hasWrapper)) {
      const prefix = `${wrapper}/`
      records = records.filter(record => record.path.startsWith(prefix)).map(record => ({ ...record, path: record.path.slice(prefix.length) }))
      sourceName = wrapper
    }
  }
  const family = deriveFamily(records, { sourceName })
  if (!family) return describePackage(records, format, sourceLabel, sourcePath)
  const files = records.filter(record => !record.directory && record.path !== FAMILY_MARKER).map(record => record.path).sort()
  const snapshot = { records, kind: 'family', family, name: family.name, description: family.description, members: family.members,
    format, sourceLabel, sourcePath, entry: family.entry, targetRelativePath: family.id, files }
  const marker = markerBytes(snapshot)
  if (!records.some(item => item.path === FAMILY_MARKER) && (records.length + 1 > limits.entries || records.reduce((sum, item) => sum + (item.bytes?.length || 0), marker.length) > limits.bundle)) throw problem('SIZE_LIMIT', '工具包大小超过导入限制。')
  return snapshot
}

// Tighten only the two invocation flags for a replaced member. This happens
// when the installed member had a restriction that its incoming YAML lacks.
// Keep the incoming body verbatim and verify every unrelated YAML value.
function restrictedBytes(bytes, name, updates) {
  let raw
  try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { throw invalid(`成员 ${name} 的说明不是有效的 UTF-8，无法安全保留原调用权限。`) }
  const opening = /^---\r?\n/.exec(raw)
  const closing = /^---\r?$/gm
  closing.lastIndex = opening[0].length
  const end = closing.exec(raw)
  const header = raw.slice(opening[0].length, end.index)
  const doc = parseDocument(header)
  if (doc.errors.length || !isMap(doc.contents)) throw invalid(`无法保留成员 ${name} 的调用权限。`)
  const expected = { ...doc.toJS(), ...updates }
  for (const [field, value] of Object.entries(updates)) doc.set(field, value)
  let changed = doc.toString({ lineWidth: 0 })
  if (!isDeepStrictEqual(parseDocument(changed).toJS(), expected)) throw invalid(`成员 ${name} 的调用字段使用了共享 YAML 引用，无法单独保留原权限。`)
  if (opening[0].endsWith('\r\n')) changed = changed.replace(/\r?\n/g, '\r\n')
  const suffixOffset = Buffer.byteLength(raw.slice(0, end.index))
  return Buffer.concat([Buffer.from(opening[0] + changed), bytes.subarray(suffixOffset)])
}

export function prepareFamily(snapshot, existingFamily, enabled) {
  const oldMembers = new Map(existingFamily?.members.map(member => [member.name, member]))
  const restrictions = new Map()
  const members = snapshot.members.map(member => {
    const old = oldMembers.get(member.name)
    if (!old) return member
    const invocation = { ...member.invocation }, updates = {}
    if (!old.invocation.modelInvocable && invocation.modelInvocable) { invocation.modelInvocable = false; updates['disable-model-invocation'] = true }
    if (!old.invocation.userInvocable && invocation.userInvocable) { invocation.userInvocable = false; updates['user-invocable'] = false }
    if (!Object.keys(updates).length) return member
    restrictions.set(member.entry, { name: member.name, updates })
    return { ...member, invocation }
  })
  const family = { ...snapshot.family, members, enabled: enabled ?? existingFamily?.enabled ?? snapshot.family.enabled }
  const records = snapshot.records.map(record => {
    const tightened = restrictions.get(record.path)
    return tightened ? { ...record, bytes: restrictedBytes(record.bytes, tightened.name, tightened.updates) } : record
  })
  const result = { ...snapshot, members, family, records }
  const bytes = markerBytes(result, family.enabled)
  result.records = records.filter(record => record.path !== FAMILY_MARKER).concat({ path: FAMILY_MARKER, directory: false, executable: false, bytes })
  if (result.records.reduce((sum, item) => sum + (item.bytes?.length || 0), 0) > limits.bundle || result.records.some(item => item.bytes?.length > limits.file)) throw problem('SIZE_LIMIT', '工具包超过导入限制。')
  return result
}
