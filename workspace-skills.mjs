import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { hostRequire, projectRoot } from './library.mjs'
import { listFamilies } from './local-families.mjs'

const native = hostRequire('@deepseek-ai/dsh-skill-filesystem')

function missing(error) {
  return ['ENOENT', 'ENOTDIR', 'FS_NOT_FOUND', 'FS_NOT_DIRECTORY'].includes(error?.code)
}

async function isDirectory(path, fs, signal) {
  if (fs) return (await fs.stat(await fs.resolve(path, { signal }), signal))?.type === 'directory'
  return (await stat(path, { throwIfNoEntry: false }))?.isDirectory() === true
}

async function hasProjectSkill(ctx, project, signal) {
  const roots = [
    { path: join(project, '.dsh', 'skills'), source: 'project-dsh', rank: 100 },
    { path: join(project, '.agents', 'skills'), source: 'project-agents', rank: 200 },
  ]
  // The native provider applies the same directory, symlink and frontmatter
  // rules to custom and project roots. Passing only these two paths limits IO.
  const reader = new native.FileSystemSkillProvider(ctx,
    { signal: new AbortController().signal, invalidate() {} },
    { includeDefaultRoots: false, customSkillDirs: roots.map(root => root.path), watch: false })
  try {
    const result = await reader.list({ signal })
    signal?.throwIfAborted()
    if ((Array.isArray(result) ? result : result.candidates).length) return true
  } finally {
    await reader.dispose()
  }
  return (await listFamilies(ctx, roots, { cwd: project, signal }, native)).candidates.length > 0
}

/** Return registered workspace IDs with actual project skills, in registry order. */
export async function workspacesWithSkills(ctx, signal) {
  signal?.throwIfAborted()
  const fs = ctx.get('fs')
  const examined = new Map()
  const found = []
  for (const { id, path } of ctx.workspaceRegistry.list()) {
    signal?.throwIfAborted()
    if (typeof path !== 'string' || !isAbsolute(path)) continue
    try {
      // A missing registration can still have an existing Git ancestor.
      if (!await isDirectory(path, fs, signal)) continue
      signal?.throwIfAborted()
      const project = await projectRoot(path, ctx)
      signal?.throwIfAborted()
      if (!examined.has(project)) examined.set(project, await hasProjectSkill(ctx, project, signal))
      if (examined.get(project)) found.push(id)
    } catch (error) {
      signal?.throwIfAborted()
      if (!missing(error)) ctx.logger.warn(`工作区 ${path} 无法检查技能目录：${error.message}`)
    }
  }
  signal?.throwIfAborted()
  return found
}
