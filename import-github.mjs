import { createHash } from 'node:crypto'
import { checkPath, checkSize, describePackage, ignoredResource, ImportFiles, limits, parseSkillMetadata, problem } from './import-files.mjs'

const shaPattern = /^[a-f0-9]{40}$/
const encodePath = parts => parts.map(encodeURIComponent).join('/')

export function githubSource(value) {
  const invalid = () => problem('INVALID_URL', '请输入公开的 GitHub 仓库或技能子目录链接。')
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\\\x00-\x1f]/.test(value)) throw invalid()
  let text = value.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) text = `https://github.com/${text}`
  if (text.startsWith('github.com/')) text = `https://${text}`
  let url, parts
  try {
    url = new URL(text)
    parts = url.pathname.replace(/^\//, '').replace(/\/$/, '').split('/').map(decodeURIComponent)
  } catch { throw invalid() }
  if (url.origin !== 'https://github.com' || url.username || url.password || !/^[a-z\d][a-z\d-]{0,38}$/i.test(parts[0])) throw invalid()
  const owner = parts[0], repo = parts[1]?.replace(/\.git$/, '')
  if (!repo || !/^[\w.-]{1,100}$/.test(repo) || repo === '.' || repo === '..') throw invalid()
  const tail = parts.slice(3).flatMap(part => part.split('/'))
  if ((parts.length > 2 && (parts[2] !== 'tree' || !tail.length)) || tail.length > limits.depth) throw invalid()
  if (tail.length) checkPath(tail.join('/'))
  const repository = `${owner}/${repo}`
  const key = `https://github.com/${repository}${tail.length ? `/tree/${encodePath(tail)}` : ''}`
  return { key, repository, tail }
}

async function responseBytes(fetch, url, accept, maximum, signal) {
  const timeout = AbortSignal.timeout(20000)
  let response
  try {
    response = await fetch(url, { redirect: 'error', credentials: 'omit', headers: { Accept: accept }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!response.ok) {
      await response.body?.cancel()
      const message = [403, 429].includes(response.status) ? 'GitHub 暂时限制了请求，请稍后重试。' : `GitHub 返回 HTTP ${response.status}，请检查仓库、版本和路径。`
      throw problem('GITHUB_HTTP', message, { status: response.status })
    }
    const length = response.headers.get('content-length')
    if (length !== null && Number(length) > maximum) {
      await response.body?.cancel()
      throw problem('SIZE_LIMIT', 'GitHub 返回的数据超过导入限制，请选择具体的技能子目录。')
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      checkSize(size, maximum)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'GITHUB_HTTP' || error.code === 'SIZE_LIMIT') throw error
    throw problem('GITHUB_UNAVAILABLE', '无法读取 GitHub 公开仓库，请检查连接后重试。', { cause: error })
  }
}

async function together(items, action) {
  let next = 0, failure
  const results = new Array(items.length)
  async function run() {
    while (!failure && next < items.length) {
      const index = next++
      try { results[index] = await action(items[index]) } catch (error) { failure = error }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, items.length) }, run))
  if (failure) throw failure
  return results
}

function regular(blob) {
  return blob.type === 'blob' && ['100644', '100755'].includes(blob.mode) && shaPattern.test(blob.sha)
}

async function rawBlob(fetch, source, revision, blob, signal) {
  if (!regular(blob)) throw problem('UNSAFE_PATH', `GitHub 技能中包含链接或子模块：${blob.path}`)
  checkSize(blob.size, limits.file)
  const bytes = await responseBytes(fetch, `https://raw.githubusercontent.com/${source.repository}/${revision}/${encodePath(blob.path.split('/'))}`, 'application/octet-stream', blob.size, signal)
  const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  if (bytes.length !== blob.size || hash !== blob.sha) throw problem('SOURCE_CHANGED', 'GitHub 文件与所选提交不一致，请重新查看仓库。')
  return bytes
}

export async function githubCandidates(source, fetch, signal) {
  const api = `https://api.github.com/repos/${source.repository}`
  async function json(endpoint, size) {
    const bytes = await responseBytes(fetch, `${api}${endpoint}`, 'application/vnd.github+json', size, signal)
    try { return JSON.parse(bytes) } catch { throw problem('GITHUB_UNAVAILABLE', 'GitHub 返回的仓库信息无效。') }
  }
  const repo = await json('', 256 * 1024)
  if (repo.private !== false || !repo.default_branch) throw problem('INVALID_URL', '请选择可匿名读取的公开 GitHub 仓库。')
  const segments = source.tail.length ? source.tail : [repo.default_branch]
  let revision, prefix, ref
  // Try the longest ref first. A slash in a branch/tag name is not necessarily
  // the boundary between the ref and the selected repository directory.
  for (let count = segments.length; count > 0; count--) {
    ref = segments.slice(0, count).join('/')
    try {
      revision = (await responseBytes(fetch, `${api}/commits/${encodeURIComponent(ref)}`, 'application/vnd.github.sha', 256, signal)).toString().trim()
    } catch (error) {
      if (count > 1 && [404, 422].includes(error.status)) continue
      throw error
    }
    if (!shaPattern.test(revision)) throw problem('GITHUB_UNAVAILABLE', 'GitHub 返回的提交版本无效。')
    prefix = source.tail.slice(count).join('/')
    break
  }
  // Walk to the selected subtree first. A large repository can truncate a
  // recursive root listing even when an individual skill is small.
  let treeSha = revision
  for (const component of prefix ? prefix.split('/') : []) {
    const directory = await json(`/git/trees/${treeSha}`, 8 * 1024 ** 2)
    const next = directory.tree?.find(entry => entry.path === component && entry.type === 'tree' && entry.mode === '040000')
    if (!next || !shaPattern.test(next.sha)) throw problem('GITHUB_PATH', '该版本中没有这个技能目录。')
    treeSha = next.sha
  }
  const tree = await json(`/git/trees/${treeSha}?recursive=1`, 8 * 1024 ** 2)
  if (!Array.isArray(tree.tree) || tree.truncated || tree.tree.length > 40000) throw problem('SIZE_LIMIT', '仓库文件列表过大，请粘贴具体的技能子目录链接。')
  const entries = tree.tree.map(entry => ({ ...entry, path: prefix ? `${prefix}/${entry.path}` : entry.path }))
  const manifests = entries.filter(entry => typeof entry.path === 'string' && (entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md')) && !ignoredResource(entry.path))
  if (manifests.length > 256) throw problem('SIZE_LIMIT', '此目录的技能超过 256 项，请选择更具体的子目录。')
  let metadataBytes = 0
  for (const blob of manifests) if (regular(blob)) {
    if (!Number.isSafeInteger(blob.size) || blob.size < 0) throw problem('GITHUB_UNAVAILABLE', 'GitHub 返回的文件大小无效。')
    if (blob.size > limits.file) continue
    metadataBytes += blob.size
    checkSize(metadataBytes, limits.bundle)
  }
  const warnings = []
  const choices = await together(manifests, async blob => {
    const folder = blob.path.split('/').slice(0, -1).join('/')
    try {
      checkPath(blob.path)
      const bytes = await rawBlob(fetch, source, revision, blob, signal)
      const info = parseSkillMetadata(bytes.toString('utf8'))
      return { ...info, path: folder || '.', format: 'folder', folder, revision, ref, entries, manifest: blob, bytes }
    } catch (error) {
      if (!['INVALID_SKILL', 'UNSAFE_PATH', 'SIZE_LIMIT'].includes(error.code)) throw error
      warnings.push(`${blob.path}：${error.message}`)
      return null
    }
  })
  return { choices: choices.filter(Boolean), sourceLabel: 'GitHub', sourcePath: source.repository, warnings }
}

export async function githubPreview(source, item, fetch, signal) {
  const { folder, revision } = item
  const prefix = folder ? `${folder}/` : ''
  const files = new ImportFiles(), downloads = []
  for (const blob of item.entries) {
    if (!blob.path.startsWith(prefix) || blob.path === folder) continue
    const relative = blob.path.slice(prefix.length)
    if (ignoredResource(relative)) continue
    if (blob.type === 'tree' && blob.mode === '040000') {
      files.reserve(relative, true)
    } else {
      if (!regular(blob)) throw problem('UNSAFE_PATH', `技能中包含链接或子模块：${relative}`)
      const record = files.reserve(relative, false, blob.size, blob.mode === '100755')
      if (blob.path === item.manifest.path) record.bytes = item.bytes
      else downloads.push({ record, blob })
    }
  }
  await together(downloads, async ({ record, blob }) => { record.bytes = await rawBlob(fetch, source, revision, blob, signal) })
  const snapshot = describePackage([...files.nodes.values()], 'folder', `GitHub · ${item.name}`, `${source.repository}${folder ? ` · ${folder}` : ''}`)
  return { ...snapshot, revision, ref: item.ref }
}
