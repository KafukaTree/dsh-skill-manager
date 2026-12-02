import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, mkdir, open, opendir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { withSkillWriteLock } from './import-commit.mjs'
import { deriveFamily, FAMILY_MARKER, parseFamilyMarker } from './import-family.mjs'
import { limits, parseSkillMetadata, problem, readFolder, readRegular } from './import-files.mjs'
import { publishFamily } from './import-native.mjs'

const recycleName = '.dsh-skill-removals'
const journalName = 'receipt.json'
const payloadName = 'payload'
const receiptId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const metadataLimit = 64 * 1024
const changed = () => problem('TARGET_CHANGED', '技能文件或目录已经改变，请刷新后重新确认。')
const denied = message => problem('REMOVAL_NOT_ALLOWED', message)

async function infoAt(path) {
  return lstat(path, { bigint: true }).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null
    throw error
  })
}

function owned(info) {
  return Boolean(info && (process.getuid === undefined || BigInt(process.getuid()) === info.uid))
}

function identity(info) { return info ? `${info.dev}/${info.ino}` : null }
function version(info) { return info ? `${identity(info)}/${info.size}/${info.mtimeNs}/${info.ctimeNs}` : null }

function validLeaf(name) {
  return typeof name === 'string' && name.length > 0 && !name.startsWith('.') && !/[\\/:\x00-\x1f\x7f]|[. ]$/.test(name)
}

async function anchorRoot(dir) {
  const path = resolve(dir.path)
  const info = await infoAt(path)
  if (!info?.isDirectory() || !owned(info) || dirname(path) === path) throw denied('技能来源目录无法验证为当前用户拥有的普通目录。')
  const root = await realpath(path)
  if (identity(await infoAt(root)) !== identity(info) || dirname(root) === root) throw changed()
  return { root, rootId: identity(info) }
}

async function verifyAnchor(dir, anchor) {
  const fresh = await anchorRoot(dir)
  if (fresh.root !== anchor.root || fresh.rootId !== anchor.rootId) throw changed()
  return fresh
}

// Catalog checks are shallow. The confirmation also checks every attachment and
// validates the actual skill headers and package manifest before offering a move.
export async function inspectRemoval(target, { deep = false, signal } = {}) {
  const { dir, kind, scope, entry, lockName, members } = target
  const leaf = basename(target.path)
  if (!validLeaf(leaf) || !skillName.test(lockName) || dirname(target.path) !== resolve(dir.path)) throw denied('只能移除技能来源目录下的独立条目。')
  const anchor = await anchorRoot(dir)
  const path = join(anchor.root, leaf)
  const info = await infoAt(path)
  if (!owned(info) || (scope === 'file' ? !info.isFile() : !info.isDirectory()) || await realpath(path) !== path) {
    throw denied('只能移除当前用户拥有的普通文件或目录，不能移除符号链接。')
  }
  await access(anchor.root, constants.W_OK | constants.X_OK)
  if (kind === 'package') {
    const manifest = join(path, FAMILY_MARKER)
    if (!owned(await infoAt(manifest))) throw denied('工具包缺少可验证的导入归属文件。')
    const marker = parseFamilyMarker((await readRegular(manifest, limits.file)).bytes.toString('utf8'))
    // An existing collection can acquire a marker just by toggling it. That
    // marker carries catalogName and does not establish import ownership.
    if (Object.hasOwn(marker, 'catalogName') || marker.id !== leaf || marker.id !== lockName || marker.members.length !== members.length ||
        !marker.members.every(member => members.some(current => current.name === member.name && current.path === join(path, member.entry)))) {
      throw denied('工具包的导入归属或完整成员清单无法验证。')
    }
  } else {
    const entryPath = join(anchor.root, entry)
    const instruction = await infoAt(entryPath)
    if (!instruction?.isFile() || !owned(instruction) || await realpath(entryPath) !== entryPath) throw denied('技能说明文件无法安全验证。')
    if (scope === 'directory' && (await infoAt(join(path, FAMILY_MARKER)) || await infoAt(join(path, 'package.json')))) {
      throw denied('技能目录属于一个工具包或项目，请从所属来源管理。')
    }
  }
  if (!deep) return
  signal?.throwIfAborted()
  const content = await fingerprint(path, scope, signal)
  if (version(info) !== content.version) throw changed()
  const records = content.records
  if (kind === 'package') {
    if (deriveFamily(records, { sourceName: leaf })?.id !== lockName) throw changed()
  } else {
    if (records && deriveFamily(records, { sourceName: leaf })) throw denied('不能拆删一个工具包中的技能。')
    const bytes = records ? records.find(record => record.path === 'SKILL.md')?.bytes : content.bytes
    if (!bytes || parseSkillMetadata(bytes.toString('utf8')).name !== lockName) throw changed()
  }
  await verifyAnchor(dir, anchor)
  return { ...target, ...anchor, path, leaf, identity: identity(info), version: content.version, digest: content.digest }
}

async function fingerprint(path, scope, signal) {
  const before = await infoAt(path)
  if (!owned(before) || (scope === 'directory' ? !before.isDirectory() : !before.isFile()) || await realpath(path) !== path) throw changed()
  const digest = createHash('sha256').update(`${identity(before)}/${before.mode}\0`)
  let records, bytes
  if (scope === 'directory') {
    records = await readFolder(path, { previous: true, signal })
    for (const record of records.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
      signal?.throwIfAborted()
      const info = await infoAt(join(path, record.path))
      if (!owned(info) || info.dev !== before.dev || (record.directory ? !info.isDirectory() : !info.isFile())) throw changed()
      digest.update(JSON.stringify([record.path, identity(info), String(info.mode), String(info.mtimeNs), record.directory, record.bytes?.length])).update('\0')
      if (record.bytes) digest.update(record.bytes)
    }
  } else {
    const file = await readRegular(path, limits.file)
    bytes = file.bytes
    digest.update(bytes)
  }
  if (version(await infoAt(path)) !== version(before)) throw changed()
  return { digest: digest.digest('hex'), version: version(before), records, bytes }
}

async function privateDirectory(path, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await infoAt(path)
  if (!info) return null
  if (!info.isDirectory() || !owned(info) || (process.platform !== 'win32' && (info.mode & 0o077n) !== 0n) || await realpath(path) !== path) {
    throw denied('技能回收目录无法安全访问。')
  }
  return identity(info)
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY)
  try { await handle.sync() } finally { await handle.close() }
}

function receipt(record, restoreReason = null, restored = false) {
  const { id, kind, name, scope, memberCount, removedAt, leaf, root } = record
  return { id, kind, name, scope, path: join(root, leaf), removedAt, ...(memberCount !== undefined && { memberCount }),
    canRestore: !restored && restoreReason === null, restoreReason }
}

async function moveWithoutReplacing(source, destination, scope) {
  if (process.platform !== 'win32' || scope !== 'file') return publishFamily(source, destination, false)
  // Windows rename can replace a regular file. A hard link reserves the name
  // exclusively, and preserves the source inode until the new name is visible.
  try { await link(source, destination) } catch (error) {
    if (error.code === 'EEXIST') throw problem('TARGET_OCCUPIED', '原位置已被占用。')
    throw error
  }
  try { await unlink(source) } catch {
    throw problem('RECOVERY_REQUIRED', `两个文件名都已保留，请核对 ${source} 与 ${destination}。`, { backupPath: source, path: destination })
  }
}

async function withRemovalLock(root, name, operation) {
  const result = await withSkillWriteLock(root, name, async () => {
    try { return { receipt: await operation() } } catch (error) {
      // Import preserves its lock directory when a backup inside it needs
      // attention. Removal keeps its backup in a separate durable journal.
      if (error.code === 'RECOVERY_REQUIRED') return { error }
      throw error
    }
  })
  if (result.error) throw result.error
  return result.receipt
}

// A durable receipt precedes the move. A crash before the move leaves no
// payload, so it will not offer recovery for a skill that was never removed.
export async function removeSkill(plan, locate, signal) {
  return withRemovalLock(plan.root, plan.lockName, async () => {
    const current = await locate()
    if (!current || current.dir.id !== plan.dir.id || current.root !== plan.root || current.rootId !== plan.rootId || current.path !== plan.path ||
        current.lockName !== plan.lockName || current.version !== plan.version || current.digest !== plan.digest) throw changed()
    const recycle = join(plan.root, recycleName)
    const recycleId = await privateDirectory(recycle, true)
    const id = randomUUID(), work = join(recycle, id), file = join(work, journalName), payload = join(work, payloadName)
    await mkdir(work, { mode: 0o700 })
    const workId = await privateDirectory(work)
    const record = { version: 1, id, root: plan.root, rootId: plan.rootId, directoryId: plan.dir.id, leaf: plan.leaf,
      kind: plan.kind, scope: plan.scope, name: plan.name, lockName: plan.lockName, removedAt: Date.now(),
      identity: plan.identity, digest: plan.digest, ...(plan.members && { memberCount: plan.members.length }) }
    try {
      const journal = await open(file, 'wx', 0o600)
      try { await journal.writeFile(JSON.stringify(record)); await journal.sync() } finally { await journal.close() }
      await syncDirectory(work)
      await syncDirectory(recycle)
      await syncDirectory(plan.root)
      await verifyAnchor(plan.dir, plan)
      if (await privateDirectory(recycle) !== recycleId || await privateDirectory(work) !== workId || version(await infoAt(plan.path)) !== plan.version) throw changed()
      signal?.throwIfAborted()
      // The destination lives in our exclusively created private directory.
      await publishFamily(plan.path, payload, false)
    } catch (error) {
      await cleanEmptyJournal(work, workId).catch(() => {})
      throw error
    }
    // A process outside the manager can change the target between inspection
    // and rename. Verify the moved tree and roll back without overwriting.
    try {
      if ((await fingerprint(payload, plan.scope)).digest !== plan.digest) throw changed()
    } catch (error) {
      try {
        await verifyAnchor(plan.dir, plan)
        if (await privateDirectory(recycle) !== recycleId || await privateDirectory(work) !== workId) throw changed()
        await moveWithoutReplacing(payload, plan.path, plan.scope)
      } catch {
        throw problem('RECOVERY_REQUIRED', `技能发生变化且原位置无法恢复。内容仍在 ${payload}。`, { backupPath: payload })
      }
      await cleanEmptyJournal(work, workId).catch(() => {})
      throw error
    }
    await syncDirectory(work).catch(() => {})
    await syncDirectory(plan.root).catch(() => {})
    return receipt(record)
  })
}

async function cleanEmptyJournal(work, workId) {
  if (await privateDirectory(work) !== workId || await infoAt(join(work, payloadName))) return
  await unlink(join(work, journalName)).catch(error => { if (error.code !== 'ENOENT') throw error })
  await rmdir(work)
}

async function readReceipt(dir, anchor, id) {
  const recycle = join(anchor.root, recycleName), work = join(recycle, id), payload = join(work, payloadName)
  const recycleId = await privateDirectory(recycle), workId = recycleId && await privateDirectory(work)
  if (!workId || !await infoAt(payload)) return null
  const record = JSON.parse((await readRegular(join(work, journalName), metadataLimit)).bytes.toString('utf8'))
  if (!record || record.version !== 1 || record.id !== id || record.root !== anchor.root || record.rootId !== anchor.rootId || record.directoryId !== dir.id ||
      !validLeaf(record.leaf) || !skillName.test(record.lockName) || !['skill', 'package'].includes(record.kind) ||
      typeof record.name !== 'string' || !Number.isSafeInteger(record.removedAt) || !['file', 'directory'].includes(record.scope) ||
      !/^\d+\/\d+$/.test(record.identity) || !/^[0-9a-f]{64}$/.test(record.digest)) return null
  if (record.kind === 'package' && (record.scope !== 'directory' || record.leaf !== record.lockName || !Number.isSafeInteger(record.memberCount) || record.memberCount < 2)) return null
  if (record.kind === 'skill' && record.scope === 'file' && (!record.leaf.endsWith('.md') || record.leaf === 'SKILL.md')) return null
  return { record, recycle, recycleId, work, workId, payload, destination: join(anchor.root, record.leaf) }
}

async function restorationReason({ record, payload, destination }) {
  const info = await infoAt(payload)
  if (!owned(info) || identity(info) !== record.identity || (record.scope === 'directory' ? !info.isDirectory() : !info.isFile())) return '回收区内容已变化，需要手动核对。'
  if (await infoAt(destination)) return '原位置已被占用。请处理占用后刷新恢复列表。'
  return null
}

const protectedReason = '原位置现与共享目录或提供方管理的来源重叠。'

export async function listRemovedSkills({ directories, withinBoundary }, signal) {
  const removed = new Map()
  for (const dir of directories) {
    signal?.throwIfAborted()
    const anchor = await anchorRoot(dir).catch(() => null)
    if (!anchor) continue
    const recycle = join(anchor.root, recycleName)
    if (!await privateDirectory(recycle).catch(() => null)) continue
    for await (const entry of await opendir(recycle)) {
      signal?.throwIfAborted()
      if (!receiptId.test(entry.name)) continue
      const stored = await readReceipt(dir, anchor, entry.name).catch(() => null)
      if (stored) removed.set(stored.record.id, receipt(stored.record,
        withinBoundary(stored.destination) ? await restorationReason(stored) : protectedReason))
    }
  }
  return [...removed.values()].sort((a, b) => b.removedAt - a.removedAt)
}

export async function restoreSkill(sources, id, signal) {
  if (!receiptId.test(id)) throw problem('INVALID_INPUT', '恢复编号无效。')
  const { directories } = await sources()
  for (const dir of directories) {
    signal?.throwIfAborted()
    const anchor = await anchorRoot(dir).catch(() => null)
    if (!anchor) continue
    const stored = await readReceipt(dir, anchor, id).catch(() => null)
    if (!stored) continue
    const { record } = stored
    return withRemovalLock(anchor.root, record.lockName, async () => {
      const currentSources = await sources()
      const currentDir = currentSources.directories.find(candidate => candidate.id === dir.id && candidate.path === dir.path)
      if (!currentDir || !currentSources.withinBoundary(stored.destination)) throw denied(protectedReason)
      await verifyAnchor(dir, anchor)
      const current = await readReceipt(dir, anchor, id)
      if (current?.workId !== stored.workId || current?.recycleId !== stored.recycleId || current?.record.digest !== record.digest) throw changed()
      const reason = await restorationReason(current)
      if (reason) throw problem(await infoAt(current.destination) ? 'TARGET_OCCUPIED' : 'TARGET_CHANGED', reason)
      const content = await fingerprint(current.payload, record.scope, signal)
      if (content.digest !== record.digest) throw changed()
      await verifyAnchor(dir, anchor)
      if (await privateDirectory(current.recycle) !== stored.recycleId || await privateDirectory(current.work) !== stored.workId ||
          version(await infoAt(current.payload)) !== content.version) throw changed()
      signal?.throwIfAborted()
      await moveWithoutReplacing(current.payload, current.destination, record.scope)
      // Check the moved path too. Put back a substituted payload if the
      // verified source name became stale immediately before the move.
      if ((await fingerprint(current.destination, record.scope).catch(() => null))?.digest !== record.digest) {
        try {
          await verifyAnchor(dir, anchor)
          if (await privateDirectory(current.recycle) !== stored.recycleId || await privateDirectory(current.work) !== stored.workId) throw changed()
          await moveWithoutReplacing(current.destination, current.payload, record.scope)
        } catch {
          throw problem('RECOVERY_REQUIRED', `恢复位置的内容已变化，请核对 ${current.destination}。`, { path: current.destination })
        }
        throw changed()
      }
      await syncDirectory(anchor.root).catch(() => {})
      await cleanEmptyJournal(current.work, current.workId).catch(() => {})
      return receipt(record, null, true)
    })
  }
  throw problem('REMOVAL_NOT_FOUND', '当前技能来源中找不到这条恢复记录。')
}
