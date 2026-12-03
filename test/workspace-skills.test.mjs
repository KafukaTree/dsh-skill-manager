import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { FAMILY_MARKER } from '../import-family.mjs'
import { hostRequire } from '../library.mjs'
import { workspacesWithSkills } from '../workspace-skills.mjs'

const { Context } = hostRequire('@deepseek-ai/cordis')
const { LocalFileSystem } = hostRequire('@deepseek-ai/dsh-fs-local')

function skill(name, fields = '') {
  return `---\nname: ${name}\ndescription: ${name} description\n${fields}---\n\nSkill instructions.\n`
}

async function setup(t, scoped = false) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-workspace-skills-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const workspaces = [], warnings = []
  const ctx = { workspaceRegistry: { list: () => workspaces }, logger: { warn: text => warnings.push(text) }, get: () => undefined }
  let fs
  if (scoped) {
    const host = new Context(), fiber = await host.plugin(LocalFileSystem, { cwd: temp })
    fs = host.get('fs')
    ctx.get = name => name === 'fs' ? fs : undefined
    t.after(() => fiber.dispose())
  }
  function register(id, relative = id) {
    const path = join(temp, relative)
    workspaces.push({ id, path })
    return path
  }
  async function put(relative, content) {
    const file = join(temp, relative)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
    return file
  }
  return { ctx, fs, warnings, temp, register, put }
}

test('marks native project definitions and package families, including disabled members', async t => {
  const h = await setup(t)
  h.register('flat')
  h.register('ordinary')
  h.register('agents')
  h.register('family')
  h.register('wrong-location')
  h.register('empty')
  await h.put('flat/.dsh/skills/first.md', skill('first', 'disable-model-invocation: true\nuser-invocable: false\n'))
  await h.put('ordinary/.dsh/skills/README.md', '# Just documentation')
  await h.put('ordinary/.agents/skills/without-entry/notes.md', '# No SKILL.md')
  await h.put('ordinary/.agents/skills/invalid/SKILL.md', skill('invalid', 'userInvocable: true\n'))
  await h.put('agents/.agents/skills/one/SKILL.md', skill('one'))
  const packageRoot = 'family/.dsh/skills/wrapper/tools'
  const members = [{ name: 'left', entry: 'skills/left/SKILL.md' }, { name: 'right', entry: 'skills/right/SKILL.md' }]
  for (const { name, entry } of members) await h.put(`${packageRoot}/${entry}`, skill(name))
  await h.put(`${packageRoot}/${FAMILY_MARKER}`, JSON.stringify({ version: 1, id: 'workshop', name: 'Workshop',
    description: 'Disabled kit', enabled: false, entry: members[0].entry, members, source: { format: 'archive', label: 'tools.zip' } }))
  await h.put('wrong-location/skills/loose/SKILL.md', skill('loose'))
  await mkdir(join(h.temp, 'empty'))
  assert.deepEqual(await workspacesWithSkills(h.ctx), ['flat', 'agents', 'family'])
})

test('uses the nearest Git root only for existing directories and refreshes between requests', async t => {
  const h = await setup(t, true)
  const file = await h.put('outer/.dsh/skills/a.md', skill('outer'))
  await mkdir(join(h.temp, 'outer', '.git'))
  await h.put('outer/nested/.git', 'gitdir: elsewhere\n')
  await mkdir(join(h.temp, 'outer', 'nested', 'child'))
  await mkdir(join(h.temp, 'outer', 'existing'))
  await h.put('outer/plain-file', 'Not a workspace directory')
  h.register('child', 'outer/existing')
  h.register('deleted', 'outer/deleted')
  h.register('plain-file', 'outer/plain-file')
  h.register('git-worktree', 'outer/nested/child')
  h.register('root', 'outer')
  h.register('alias', 'outer/existing')
  const original = h.fs.listDir.bind(h.fs)
  let reads = 0
  h.fs.listDir = (target, signal) => {
    if (target.displayPath === dirname(file)) reads++
    return original(target, signal)
  }
  assert.deepEqual(await workspacesWithSkills(h.ctx), ['child', 'root', 'alias'])
  assert.equal(reads, 1)
  await rm(file)
  await h.put('outer/nested/.agents/skills/worktree.md', skill('worktree'))
  assert.deepEqual(await workspacesWithSkills(h.ctx), ['git-worktree'])
})

test('reads only the project roots through the scoped filesystem and retains native symlinks', async t => {
  const h = await setup(t, true)
  h.register('empty')
  h.register('blocked')
  h.register('link')
  const redirected = h.register('redirected')
  await mkdir(join(h.temp, 'empty'))
  const denied = await h.put('blocked/.dsh/skills/no.md', skill('blocked'))
  const global = await h.put('global/.dsh/skills/global.md', skill('global'))
  const external = await h.put('external/linked/SKILL.md', skill('linked'))
  const linkedRoot = join(h.temp, 'link/.agents/skills')
  const redirectedRoot = join(h.temp, 'external/other-skills')
  await h.put('external/other-skills/shared.md', skill('shared'))
  await mkdir(linkedRoot, { recursive: true })
  await symlink(dirname(external), join(linkedRoot, 'bundle'), 'dir')
  await mkdir(join(redirected, '.dsh'), { recursive: true })
  await symlink(redirectedRoot, join(redirected, '.dsh', 'skills'), 'dir')

  const listDir = h.fs.listDir.bind(h.fs), listed = []
  h.fs.listDir = (target, signal) => {
    listed.push(target.displayPath)
    if (target.displayPath === dirname(denied)) throw Object.assign(new Error('denied by scoped filesystem'), { code: 'EACCES' })
    return listDir(target, signal)
  }
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dirname(dirname(global))
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  assert.deepEqual(await workspacesWithSkills(h.ctx), ['link', 'redirected'])
  assert.ok(listed.includes(dirname(denied)))
  assert.ok(listed.includes(linkedRoot))
  assert.ok(!listed.includes(dirname(global)))
  assert.ok(h.warnings.some(message => message.includes('denied by scoped filesystem')))
})

test('stops on abort before discovery and while checking a workspace', async t => {
  const h = await setup(t, true)
  const root = h.register('first')
  h.register('second')
  await h.put('first/.dsh/skills/a.md', skill('first'))
  const controller = new AbortController(), reason = new Error('cancel marker scan')
  const resolve = h.fs.resolve.bind(h.fs), paths = []
  h.fs.resolve = async (path, options) => {
    paths.push(path)
    assert.equal(options.signal, controller.signal)
    controller.abort(reason)
    return resolve(path, options)
  }
  await assert.rejects(workspacesWithSkills(h.ctx, controller.signal), error => error === reason)
  assert.deepEqual(paths, [root])
  await assert.rejects(workspacesWithSkills(h.ctx, controller.signal), error => error === reason)
  assert.deepEqual(paths, [root])
})
