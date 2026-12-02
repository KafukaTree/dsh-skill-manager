import { createHash } from 'node:crypto'
import { link, lstat, mkdir, opendir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { deriveFamily, FAMILY_MARKER, prepareFamily } from './import-family.mjs'
import { publishFamily } from './import-native.mjs'
import { checkSize, limits, parseSkillMetadata, problem, readFolder, readRegular, statOrNull } from './import-files.mjs'

const inFlight = new Map()
const occupied = message => problem('TARGET_OCCUPIED', message)

async function targetRoot(directory) {
  if (!directory || typeof directory.id !== 'string' || !directory.id || typeof directory.path !== 'string' || !path.isAbsolute(directory.path) || directory.writable === false) {
    throw problem('INVALID_TARGET', '请选择已登记且可写的技能目录。')
  }
  let stat = await statOrNull(directory.path)
  if (!stat && directory.kind === 'personal' && directory.writable === true) {
    await mkdir(directory.path, { recursive: true })
    stat = await lstat(directory.path)
  }
  if (!stat?.isDirectory()) throw problem('INVALID_TARGET', '目标目录已变化，请刷新技能目录。')
  return { root: await realpath(directory.path), dev: stat.dev, ino: stat.ino }
}

async function verifyRoot(directory, anchor) {
  const stat = await statOrNull(directory.path)
  if (!stat?.isDirectory() || stat.dev !== anchor.dev || stat.ino !== anchor.ino || await realpath(directory.path) !== anchor.root) {
    throw problem('INVALID_TARGET', '存放目录已变化，请重新选择。')
  }
}

async function instructionAt(target) {
  try {
    const actual = await realpath(target)
    const stat = await lstat(actual)
    if (stat.isDirectory()) {
      const entry = path.join(actual, 'SKILL.md')
      return { entry: await realpath(entry), directory: true }
    }
    if (stat.isFile() && target.endsWith('.md')) return { entry: actual, directory: false }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
  }
  return null
}

async function fingerprint(target, directory, records) {
  const info = await lstat(target)
  const digest = createHash('sha256').update(`${info.dev}/${info.ino}\0`)
  if (directory) {
    const contents = records ?? await readFolder(target, { previous: true })
    for (const record of contents.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
      digest.update(JSON.stringify([record.path, record.directory, record.executable, record.bytes?.length])).update('\0')
      if (record.bytes) digest.update(record.bytes)
    }
  } else {
    const { bytes, executable } = await readRegular(target, limits.file)
    digest.update(executable ? 'x' : '-').update(bytes)
  }
  return digest.digest('hex')
}

async function existingSkill(root, desired, name) {
  const matches = []
  let count = 0
  for await (const item of await opendir(root)) {
    checkSize(++count, limits.rootEntries)
    const target = path.join(root, item.name)
    if (!item.isDirectory() && !item.isSymbolicLink() && !item.name.endsWith('.md')) continue
    const located = await instructionAt(target)
    if (!located) continue
    const instruction = await statOrNull(located.entry)
    if (!instruction?.isFile()) continue
    let metadata
    try { metadata = parseSkillMetadata((await readRegular(located.entry, limits.header, true)).bytes.toString('utf8')) } catch (error) {
      if (error.code === 'INVALID_SKILL' || error.code === 'ENOENT') continue
      throw error
    }
    if (metadata.name !== name) continue
    if (item.isSymbolicLink() || (located.directory && located.entry !== path.join(target, 'SKILL.md'))) {
      throw occupied(`同名技能使用了符号链接，请在目录中手动处理：${target}`)
    }
    if (located.directory && await statOrNull(path.join(target, FAMILY_MARKER))) throw occupied(`同名技能属于已保存的工具包：${target}`)
    matches.push({ path: target, ...located })
  }
  const selected = matches[0]
  if (matches.length > 1) throw occupied(`此目录中有多个名为 ${name} 的技能，请先处理重复项。`)
  if (await statOrNull(desired) && selected?.path !== desired) throw occupied(`目标路径已被其他文件或目录占用：${desired}`)
  if (!selected) return null
  try {
    if (selected.directory) {
      const records = await readFolder(selected.path, { previous: true })
      if (deriveFamily(records, { sourceName: path.basename(selected.path) })) throw occupied('同名技能属于多成员工具包。')
      return { ...selected, signature: await fingerprint(selected.path, true, records) }
    }
    return { ...selected, signature: await fingerprint(selected.path, false) }
  } catch (error) {
    throw occupied(`无法安全替换现有技能 ${selected.path}。${error.message}`)
  }
}

async function existingFamily(target, snapshot) {
  const stat = await statOrNull(target)
  if (!stat) return null
  if (!stat.isDirectory() || await realpath(target) !== target) throw occupied(`工具包保存位置已被占用：${target}`)
  try {
    const records = await readFolder(target, { previous: true })
    const family = deriveFamily(records, { sourceName: path.basename(target) })
    const managed = records.some(record => record.path === FAMILY_MARKER)
    const sharedMember = family?.members.some(old => snapshot.members.some(next => old.name === next.name))
    if (!family || family.id !== snapshot.family.id || (!managed && !sharedMember)) throw occupied('目录中已有其他内容。')
    return { path: target, entry: target, directory: true, family, signature: await fingerprint(target, true, records) }
  } catch (error) {
    throw occupied(`无法安全替换现有目录 ${target}。${error.message}`)
  }
}

function requireConfirmation(state, existing, directory, anchor, replace, targetPath) {
  if (!existing) {
    state.confirmation = null
    if (replace) throw problem('TARGET_CHANGED', '原有技能已移除，请重新确认导入位置。')
    return
  }
  const signature = JSON.stringify([directory.id, anchor.root, anchor.dev, anchor.ino, existing.path, existing.signature])
  if (!replace || state.confirmation !== signature) {
    state.confirmation = signature
    const subject = existing.family ? `工具包（${existing.family.members.length} 个成员）` : '技能'
    const message = existing.entry === targetPath ? `目标目录已有同名${subject}，替换将更新 ${existing.entry}。` : `同名${subject}位于 ${existing.entry}。替换后将保存到 ${targetPath}。`
    throw problem('CONFLICT', message, { existingPath: existing.entry, targetPath })
  }
}

async function stagePackage(payload, snapshot) {
  if (snapshot.format === 'markdown') {
    await writeFile(payload, snapshot.records[0].bytes, { flag: 'wx', mode: 0o644 })
    return
  }
  await mkdir(payload, { mode: 0o755 })
  for (const record of snapshot.records) {
    const target = path.join(payload, record.path)
    if (record.directory) await mkdir(target, { mode: 0o755 })
    else await writeFile(target, record.bytes, { flag: 'wx', mode: record.executable ? 0o755 : 0o644 })
  }
}

// link(2) fails on every existing file. On POSIX, reserve an empty directory
// exclusively first, since rename(2) by itself would replace someone else's
// empty directory. Windows refuses to rename a directory over any other entry.
async function publish(source, destination, directory) {
  if (!directory) { await link(source, destination); return }
  if (process.platform === 'win32') { await rename(source, destination); return }
  await mkdir(destination, { mode: 0o700 })
  const placeholder = await lstat(destination)
  try { await rename(source, destination) } catch (error) {
    const stat = await statOrNull(destination)
    if (stat?.dev === placeholder.dev && stat.ino === placeholder.ino) await rmdir(destination).catch(() => {})
    throw error
  }
}

async function transaction(snapshot, state, directory, anchor, replace, work, enabled) {
  const { root } = anchor
  const targetPath = path.join(root, snapshot.targetRelativePath)
  const flat = snapshot.format === 'markdown'
  const isFamily = snapshot.kind === 'family'
  const destination = flat || isFamily ? targetPath : path.dirname(targetPath)
  const inspectTarget = () => isFamily ? existingFamily(destination, snapshot) : existingSkill(root, destination, snapshot.name)
  const payload = path.join(work, 'payload'), backup = path.join(work, 'previous')
  let moved
  try {
    await verifyRoot(directory, anchor)
    let existing = await inspectTarget()
    requireConfirmation(state, existing, directory, anchor, replace, targetPath)
    const saved = isFamily ? prepareFamily(snapshot, existing?.family, enabled) : snapshot
    await stagePackage(payload, saved)
    await verifyRoot(directory, anchor)
    existing = await inspectTarget()
    requireConfirmation(state, existing, directory, anchor, replace, targetPath)
    const receipt = { name: snapshot.name, path: targetPath, directoryId: directory.id, format: snapshot.format, sourceLabel: snapshot.sourceLabel, sourcePath: snapshot.sourcePath, replaced: Boolean(existing) }
    if (isFamily) {
      await publishFamily(payload, destination, Boolean(existing))
      if (existing) {
        try {
          if (await fingerprint(payload, true) !== existing.signature) throw problem('TARGET_CHANGED', '原有工具包已变化，请重新确认替换。')
        } catch (error) {
          try { await publishFamily(payload, destination, true) } catch {
            throw problem('RECOVERY_REQUIRED', `原工具包保留在 ${payload}，请恢复后重试。`, { backupPath: payload, cause: error })
          }
          throw error
        }
      }
      const members = saved.members.map(member => ({ ...member, path: path.join(destination, member.entry) }))
      return { ...receipt, kind: 'family', enabled: saved.family.enabled, familyRoot: destination, path: path.join(destination, saved.entry), family: { ...saved.family, members }, members }
    }
    if (existing) {
      await rename(existing.path, backup)
      moved = existing
      if (await fingerprint(backup, existing.directory) !== existing.signature) throw problem('TARGET_CHANGED', '原有技能已变化，请重新确认替换。')
    }
    await publish(payload, destination, !flat)
    return receipt
  } catch (error) {
    if (moved) {
      try { await publish(backup, moved.path, moved.directory) } catch {
        throw problem('RECOVERY_REQUIRED', `原路径被占用，原技能保留在 ${backup}。`, { backupPath: backup, cause: error })
      }
    }
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw occupied(`目标路径已变化，请重新检查：${destination}`)
    throw error
  }
}

async function locked(work, operation) {
  try { await mkdir(work, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') throw problem('IMPORT_BUSY', `此技能已有写入事务。请稍后重试；中断事务保存在 ${work}。`)
    throw error
  }
  const marker = await lstat(work)
  let result, failure
  try { result = await operation(work) } catch (error) { failure = error }
  // Only remove our transaction, never a path swapped in by another writer.
  const current = await statOrNull(work)
  if (failure?.code !== 'RECOVERY_REQUIRED' && current?.dev === marker.dev && current.ino === marker.ino) {
    try { await rm(work, { recursive: true }) } catch (error) {
      if (result && typeof result === 'object') result.warning = `技能已写入，事务目录待清理：${work}`
      else if (!failure) throw error
    }
  }
  if (failure) throw failure
  return result
}

/** Serialize import and invocation-policy edits for one name across Host instances. */
export async function withSkillWriteLock(root, name, operation) {
  const canonical = await realpath(root)
  const key = `${canonical}\0${name}`
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 24)
  const work = path.join(canonical, `.dsh-skill-import-${digest}`)
  const previous = inFlight.get(key) || Promise.resolve()
  const pending = previous.catch(() => {}).then(() => locked(work, operation))
  inFlight.set(key, pending)
  try { return await pending } finally { if (inFlight.get(key) === pending) inFlight.delete(key) }
}

export async function commitPackage(snapshot, state, directory, replace, enabled) {
  const anchor = await targetRoot(directory)
  return withSkillWriteLock(anchor.root, snapshot.family?.id ?? snapshot.name, work => transaction(snapshot, state, directory, anchor, replace, work, enabled))
}
