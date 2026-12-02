import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { FAMILY_MARKER } from '../import-family.mjs'
import { hostRequire } from '../library.mjs'
import { getFamily, listFamilies } from '../local-families.mjs'

const native = hostRequire('@deepseek-ai/dsh-skill-filesystem')
const { Context } = hostRequire('@deepseek-ai/cordis')
const { LocalFileSystem } = hostRequire('@deepseek-ai/dsh-fs-local')
const all = { modelInvocable: true, userInvocable: true }
const none = { modelInvocable: false, userInvocable: false }

function skill(name, extra = '', body = '原始 Markdown。') {
  return `---\nname: ${name}\ndescription: ${name} 的说明\n${extra}---\n\n${body}\n`
}

async function setup(t, scoped = false) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-family-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const path = join(temp, 'shared'), warnings = []
  let fs
  if (scoped) {
    const host = new Context(), fiber = await host.plugin(LocalFileSystem, { cwd: temp })
    fs = host.get('fs')
    t.after(() => fiber.dispose())
  }
  const ctx = { get: () => fs, logger: { warn: text => warnings.push(text) } }
  async function put(relative, data) {
    const file = join(path, relative)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data)
    return file
  }
  const list = (root = {}, options = {}) => listFamilies(ctx, [{ path, source: 'user-dsh', rank: 400, ...root }], options, native)
  const get = (candidate, options = {}) => getFamily(ctx, candidate, options, native)
  return { path, temp, ctx, fs, put, list, get, warnings }
}

for (const scoped of [false, true]) {
  test(`discovers wrapped families, leaves native personal skills independent and uses the current native body (${scoped ? 'DSH fs' : 'local fs'})`, async t => {
    const h = await setup(t, scoped)
    const prefix = 'archive/extracted/套件'
    const file = await h.put(`${prefix}/skills/one/SKILL.md`, skill('alpha', 'whenToUse: now\nmetadata: {revision: 2}\nuser-invocable: false\n'))
    await h.put(`${prefix}/skills/two/SKILL.md`, skill('beta'))
    await h.put(`${prefix}/skills/one/examples/example/SKILL.md`, skill('sample'))
    await h.put(`${prefix}/automations/other/skills/examples/SKILL.md`, skill('auxiliary'))
    await h.put(`${prefix}/README.md`, '# Workshop Kit\n\nWorkshop instructions.\n')
    for (const name of ['personal-a', 'personal-b']) {
      await h.put(`${name}/SKILL.md`, skill(name))
      await h.put(`standalone/references/${name}/SKILL.md`, skill(`unused-${name}`))
    }
    await h.put('standalone/SKILL.md', skill('standalone'))
    await h.put('README.md', '# Personal index')
    const { candidates, complete } = await h.list()
    assert.equal(complete, true, h.warnings.join('\n'))
    assert.deepEqual(candidates.map(item => item.name), ['alpha', 'beta'])
    const [one] = candidates
    assert.equal(one.provider, 'dsh-skill-manager-directories')
    assert.equal(one.source, 'user-dsh')
    assert.equal(one.rank, 400)
    assert.equal(one.whenToUse, 'now')
    assert.equal(one.metadata.revision, 2)
    assert.equal('content' in one, false)
    assert.deepEqual(one.locator, { path: file, directory: dirname(file) })
    const { markerTemplate, ...family } = one.family
    assert.deepEqual(family, { root: join(h.path, prefix), sourceRoot: h.path, memberRoot: dirname(file),
      name: 'workshop-kit', label: 'Workshop Kit', description: 'Workshop instructions.', enabled: true,
      markerId: null, memberInvocation: { modelInvocable: true, userInvocable: false } })
    assert.equal(markerTemplate, candidates[1].family.markerTemplate)
    assert.equal(markerTemplate.id, 'workshop-kit')
    await writeFile(file, skill('alpha', 'metadata: {revision: 3}\ndisable-model-invocation: true\n', '## Updated\n\nRead `resources/a`.'))
    const full = await h.get(one)
    assert.equal(full.content, '## Updated\n\nRead `resources/a`.')
    assert.deepEqual(full.metadata, { revision: 3 })
    assert.deepEqual(full.invocation, { modelInvocable: false, userInvocable: true })
    assert.deepEqual(full.resourceBase, { kind: 'directory', path: dirname(file) })
  })
}

test('a managed root may directly own named members, while an undocumented or mixed flat index stays independent', async t => {
  const h = await setup(t)
  const root = { includeDirect: true, source: 'custom', rank: 300 }
  for (const name of ['aa', 'bb']) await h.put(`${name}/SKILL.md`, skill(name))
  assert.deepEqual((await h.list(root)).candidates, [])
  await h.put('README.md', '# Workshop Kit\n\nA dedicated collection.')
  const documented = await h.list(root)
  assert.deepEqual(documented.candidates.map(row => row.name), ['aa', 'bb'])
  assert.ok(documented.candidates.every(row => row.family.root === h.path && row.family.label === 'Workshop Kit'))
  assert.deepEqual((await h.list(root, { cwd: h.path })).candidates, [])
  await h.put('manual.md', skill('independent-flat'))
  assert.deepEqual((await h.list(root)).candidates, [])
  await h.put('manual.md', 'ordinary supporting documentation')
  await h.put('package.json', JSON.stringify({ name: '@example/tools', displayName: 'Tools', description: 'npm family' }))
  const { candidates: npm } = await h.list(root)
  assert.ok(npm.length === 2 && npm.every(row => row.family.name === '@example/tools' && row.family.label === 'Tools' && row.family.description === 'npm family'))
  await h.put('plain/工具箱/left/SKILL.md', skill('cc'))
  await h.put('plain/工具箱/right/SKILL.md', skill('dd'))
  const ordinary = await h.list()
  assert.ok(ordinary.candidates.length === 2 && ordinary.candidates.every(row => row.family.name === '工具箱'))
})

test('a root instruction with conventional child skills is one family and keeps its root resources', async t => {
  const h = await setup(t)
  const rootFile = await h.put('suite/SKILL.md', skill('primary'))
  await h.put('suite/.claude/skills/child/SKILL.md', skill('child'))
  await h.put('suite/examples/a/SKILL.md', skill('example-a'))
  await h.put('suite/examples/b/SKILL.md', skill('example-b'))
  const found = await h.list()
  assert.equal(found.complete, true)
  assert.deepEqual(found.candidates.map(row => row.name), ['primary', 'child'])
  const primary = found.candidates[0]
  assert.equal(primary.path, rootFile)
  assert.equal(primary.family.root, primary.resourceBase.path)
  assert.equal((await h.get(primary)).name, 'primary')
})

test('imported membership can name deep entries and both invocation flags follow the current marker', async t => {
  const h = await setup(t, true)
  const marker = { version: 1, id: 'workshop-kit', name: '导入的合集', description: '说明', enabled: false, entry: 'guide.md',
    source: { format: 'archive', label: 'workshop.zip' }, members: [{ name: 'one', entry: 'tools/one/SKILL.md' }, { name: 'two', entry: 'docs/products/two/SKILL.md' }] }
  const mark = await h.put(`workshop-kit/${FAMILY_MARKER}`, JSON.stringify(marker))
  await h.put('workshop-kit/guide.md', 'Intro')
  for (const member of marker.members) await h.put(`workshop-kit/${member.entry}`, skill(member.name, member.name === 'two' ? 'user-invocable: false\n' : ''))
  const found = await h.list()
  assert.deepEqual(found.candidates.map(row => row.name), ['one', 'two'], h.warnings.join('\n'))
  const [one, two] = found.candidates
  assert.equal(one.family.markerId, marker.id)
  assert.equal(one.family.label, marker.name)
  assert.ok(found.candidates.every(row => row.family.enabled === false))
  assert.deepEqual(one.family.memberInvocation, all)
  assert.deepEqual(one.invocation, none)
  assert.deepEqual((await h.get(two)).invocation, none)
  await writeFile(mark, JSON.stringify({ ...marker, enabled: true }))
  assert.deepEqual((await h.get(one)).invocation, all)
  assert.deepEqual((await h.get(two)).invocation, { modelInvocable: true, userInvocable: false })
  await writeFile(mark, JSON.stringify({ ...marker, members: [marker.members[0], { name: 'bad', entry: '../other/SKILL.md' }] }))
  assert.deepEqual((await h.list()).candidates, [])
  await assert.rejects(h.get(one), { code: 'UNSAFE_PATH' })
})

test('rejects linked roots and replaced files, forged locators and unavailable filesystem mappings', async t => {
  const h = await setup(t)
  const first = await h.put('suite/a/SKILL.md', skill('a'))
  await h.put('suite/b/SKILL.md', skill('b'))
  const away = join(h.temp, 'outside')
  await mkdir(away)
  const external = join(away, 'SKILL.md')
  await writeFile(external, skill('outside'))
  await symlink(away, join(h.path, 'suite', 'outside'), 'dir')
  const alias = join(h.temp, 'alias')
  await symlink(h.path, alias, 'dir')
  assert.deepEqual((await h.list({ path: alias })).candidates, [])
  const { candidates } = await h.list()
  assert.deepEqual(candidates.map(row => row.name), ['a', 'b'])
  const [row] = candidates
  assert.equal(await h.get({ ...row, locator: { path: external, directory: away } }), undefined)
  const hidden = { get: () => ({ processPathFromHostPath() {} }), logger: h.ctx.logger }
  assert.deepEqual((await listFamilies(hidden, [{ path: h.path, rank: 300, source: 'custom' }], {}, native)).candidates, [])
  assert.equal(await getFamily(hidden, row, {}, native), undefined)
  await rename(first, join(away, 'original.md'))
  await symlink(external, first)
  assert.equal(await h.get(row), undefined)
  await assert.rejects(h.get(row, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(h.list({}, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('a raw family’s first marker keeps its verified catalog identity through reload', async t => {
  const h = await setup(t)
  const packages = [['工具集', '工具集'], ['npm', '@acme/tools'], ['extracted', 'workshop-kit']]
  await h.put('npm/package.json', JSON.stringify({ name: '@acme/tools', displayName: 'Tools' }))
  await h.put('extracted/README.md', '# Workshop Kit\n\nText')
  for (const [dir] of packages) for (const name of ['one', 'two']) await h.put(`${dir}/${name}/SKILL.md`, skill(name))
  const initial = (await h.list()).candidates
  for (const [dir, name] of packages) {
    const rows = initial.filter(row => row.family.root === join(h.path, dir))
    assert.equal(rows.length, 2)
    assert.equal(rows[0].family.name, name)
    const template = rows[0].family.markerTemplate
    assert.equal(rows[1].family.markerTemplate, template)
    await h.put(`${dir}/${FAMILY_MARKER}`, JSON.stringify({ ...template, enabled: false }))
  }
  const reloaded = await h.list()
  assert.equal(reloaded.complete, true)
  assert.equal(reloaded.candidates.length, 6)
  for (const row of reloaded.candidates) {
    const old = initial.find(item => item.path === row.path).family
    assert.equal(row.family.name, old.name)
    assert.equal(row.family.markerId, old.markerTemplate.id)
    assert.equal(row.family.markerTemplate, undefined)
    assert.deepEqual(row.invocation, none)
  }
  const template = initial.find(row => row.family.name === '@acme/tools').family.markerTemplate
  await h.put(`npm/${FAMILY_MARKER}`, JSON.stringify({ ...template, catalogName: '../../fake' }))
  assert.equal((await h.list()).candidates.find(row => row.family.root === join(h.path, 'npm')).family.name, template.id)
})

test('discovery reports bounded work with an incomplete observation and retries the root independently', async t => {
  const h = await setup(t, true)
  await h.put('suite/a/SKILL.md', skill('a'))
  await h.put('suite/b/SKILL.md', skill('b'))
  const noisy = new Proxy(h.fs, { get(target, key) {
    if (key === 'listDir') return () => Array.from({ length: 8193 }, (_, i) => ({ name: String(i), type: 'file' }))
    const value = target[key]
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const excessive = await listFamilies({ ...h.ctx, get: () => noisy }, [{ path: h.path, source: 'custom', rank: 300 }], {}, native)
  assert.deepEqual(excessive, { complete: false, candidates: [] })
  assert.equal((await h.list()).candidates.length, 2)
})

test('the installed preset skills root yields a complete observation inside Electron ASAR', { skip: !process.versions.electron }, async () => {
  const require = createRequire(join(process.resourcesPath, 'app.asar/dsh/package.json'))
  const path = join(dirname(require.resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
  const found = await listFamilies({ get: () => undefined, logger: console }, [{ path, source: 'custom', rank: 300 }], {}, native)
  assert.equal(found.complete, true)
})
