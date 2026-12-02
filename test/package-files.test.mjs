import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { Dir, renameSync, symlinkSync } from 'node:fs'
import { access, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { browsePackage, browseSkill } from '../package-files.mjs'

async function fixture(t) {
  const temp = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-package-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = path.join(temp, 'installed')
  await mkdir(root)
  const pkg = { id: 'pkg-id', name: '@example/skills', label: 'Example', root }
  const context = { cwd: temp, agent: { id: 'session' } }
  const items = [{ name: 'first', package: pkg }, { name: 'second', package: { ...pkg } }, { name: 'standalone', package: null }]
  const library = { async list(cwd, agent) {
    return { items: cwd === context.cwd && agent === context.agent ? items : [] }
  } }
  const signal = new AbortController().signal
  const entries = (relative = '', offset = 0) => browsePackage(library, context, pkg.id, { path: relative, offset }, true, signal)
  const file = relative => browsePackage(library, context, pkg.id, { path: relative }, false, signal)
  return { root, temp, pkg, entries, file, library, context, items, signal }
}

test('uses only a package root currently visible to the requesting agent and checks browser paths', async t => {
  const h = await fixture(t)
  await writeFile(path.join(h.root, 'README.md'), 'package contents')
  await writeFile(path.join(h.temp, 'README.md'), 'outside contents')
  const read = (id, input, context = h.context) => browsePackage(h.library, context, id, input, false, h.signal)
  assert.equal((await read(h.pkg.id, { root: h.temp, path: 'README.md' })).content, 'package contents')
  for (const relative of ['', '.', '..', '/README.md', '../README.md', 'docs/../README.md', 'docs//README.md', 'docs/', 'C:/README.md', 'C:README.md', 'a\\b', 'a\0b']) {
    await assert.rejects(h.file(relative), { code: 'INVALID_PACKAGE_PATH' })
  }
  for (const invalid of [-1, 0.5, '20', null, Number.POSITIVE_INFINITY]) await assert.rejects(h.entries('', invalid), { code: 'INVALID_INPUT' })
  await assert.rejects(read(h.temp, { path: 'README.md' }), { code: 'PACKAGE_NOT_FOUND' })
  await assert.rejects(read(h.pkg.id, { path: 'README.md' }, { ...h.context, agent: {} }), { code: 'PACKAGE_NOT_FOUND' })
  h.items.push({ package: { ...h.pkg, root: h.temp } })
  await assert.rejects(h.file('README.md'), { code: 'PACKAGE_NOT_FOUND' })
  h.items.splice(0)
  await assert.rejects(h.file('README.md'), { code: 'PACKAGE_NOT_FOUND' })
})

test('lists one directory at a time with stable paging, directory-first and natural name order', async t => {
  const h = await fixture(t)
  await Promise.all(['docs', 'empty', '围绕'].map(name => mkdir(path.join(h.root, name))))
  await writeFile(path.join(h.root, 'docs', '说明-😀.md'), '有关组件的说明。')
  const files = Array.from({ length: 513 }, (_, index) => `file-${index + 1}.txt`)
  for (let offset = 0; offset < files.length; offset += 32) {
    await Promise.all(files.slice(offset, offset + 32).map(name => writeFile(path.join(h.root, name), 'x')))
  }
  const first = await h.entries()
  assert.equal(first.path, '')
  assert.equal(first.entries.length, 100)
  assert.equal(first.nextOffset, 100)
  assert.ok(first.entries.slice(0, 3).every(row => row.kind === 'directory'))
  const rows = [...first.entries]
  let offset = first.nextOffset
  while (offset !== null) {
    const page = await h.entries('', offset)
    rows.push(...page.entries)
    offset = page.nextOffset
  }
  assert.deepEqual(rows.slice(3).map(row => row.name), files)
  assert.ok(rows.slice(3).every(row => row.size === 1 && row.path === row.name))
  assert.deepEqual(await h.entries('empty'), { path: 'empty', root: h.root, entries: [], nextOffset: null })
  assert.deepEqual((await h.entries('', 10000)).entries, [])
  const child = (await h.entries('docs')).entries[0]
  assert.equal(child.path, 'docs/说明-😀.md')
  assert.equal((await h.file(child.path)).content, '有关组件的说明。')
  await assert.rejects(h.entries(child.path), { code: 'NOT_A_DIRECTORY' })
  await assert.rejects(h.file('docs'), { code: 'NOT_A_FILE' })
  await assert.rejects(h.file('does-not-exist'), { code: 'RESOURCE_NOT_FOUND' })
})

test('previews UTF-8 and BOM-marked UTF-16 text with byte limits and no partial characters', async t => {
  const h = await fixture(t)
  const limit = 128 * 1024
  const prefix = 'x'.repeat(limit - 2)
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文🙂', 'utf16le')])
  const bigEndian = Buffer.from(utf16).swap16()
  const exact = 'y'.repeat(limit - 3) + '终'
  const sources = { '跨界.md': prefix + '你好！', 'utf16.txt': utf16, 'utf16be.txt': bigEndian, exact, empty: '',
    script: '#!/bin/sh\nexit 1\n', encoded: Buffer.from([0, 1, 2]), badUtf8: Buffer.from([0xff, 0xf9]), pdf: '%PDF-1.4\n' }
  await Promise.all(Object.entries(sources).map(([name, data]) => writeFile(path.join(h.root, name), data)))
  const large = await h.file('跨界.md')
  assert.equal(large.kind, 'text')
  assert.equal(large.truncated, true)
  assert.equal(large.size, Buffer.byteLength(sources['跨界.md']))
  assert.equal(large.content, prefix)
  assert.equal((await h.file('exact')).content, exact)
  assert.equal((await h.file('exact')).truncated, false)
  assert.equal((await h.file('utf16.txt')).content, '中文🙂')
  assert.equal((await h.file('utf16be.txt')).content, '中文🙂')
  assert.equal((await h.file('empty')).content, '')
  assert.equal((await h.file('script')).content, sources.script)
  for (const name of ['encoded', 'badUtf8', 'pdf']) {
    assert.deepEqual(await h.file(name), { path: name, kind: 'binary', size: Buffer.byteLength(sources[name]) })
  }
})

test('omits Finder and manager metadata while retaining other dotfiles', async t => {
  const h = await fixture(t)
  await mkdir(path.join(h.root, '__MACOSX'))
  await writeFile(path.join(h.root, '__MACOSX', 'cache'), 'metadata')
  await Promise.all(['.DS_Store', '.dsh-skill-family.json', '.editorconfig'].map(name => writeFile(path.join(h.root, name), 'data')))
  assert.deepEqual((await h.entries()).entries.map(row => row.name), ['.editorconfig'])
  assert.equal((await h.file('.editorconfig')).content, 'data')
  for (const relative of ['.DS_Store', '.dsh-skill-family.json', '__MACOSX/cache']) await assert.rejects(h.file(relative), { code: 'INVALID_PACKAGE_PATH' })
})

test('lists links without following them, including intermediate links and a replaced package root', async t => {
  const h = await fixture(t)
  const elsewhere = path.join(h.temp, 'elsewhere')
  await mkdir(elsewhere)
  await writeFile(path.join(elsewhere, 'outside.txt'), 'private outside data')
  await writeFile(path.join(h.root, 'inside.txt'), 'ordinary')
  await Promise.all([
    symlink(elsewhere, path.join(h.root, 'linked-dir'), 'dir'),
    symlink(path.join(elsewhere, 'outside.txt'), path.join(h.root, 'linked-file'), 'file'),
    symlink(path.join(h.root, 'inside.txt'), path.join(h.root, 'internal-link'), 'file'),
  ])
  assert.equal((await h.entries()).entries.filter(row => row.kind === 'link').length, 3)
  for (const name of ['linked-dir/outside.txt', 'linked-file', 'internal-link']) await assert.rejects(h.file(name), { code: 'PACKAGE_LINK' })
  await assert.rejects(h.entries('linked-dir'), { code: 'PACKAGE_LINK' })
  await rename(h.root, path.join(h.temp, 'moved-package'))
  await symlink(elsewhere, h.root, 'dir')
  await assert.rejects(h.file('outside.txt'), { code: 'PACKAGE_CHANGED' })
})

test('omits special files and refuses to open a named pipe', { skip: process.platform === 'win32' }, async t => {
  const h = await fixture(t)
  await promisify(execFile)('mkfifo', [path.join(h.root, 'pipe')])
  assert.deepEqual((await h.entries()).entries, [])
  await assert.rejects(h.file('pipe'), { code: 'NOT_A_FILE' })
})

test('rejects a child directory replaced while a listing is in progress', async t => {
  const h = await fixture(t)
  const child = path.join(h.root, 'resources')
  const outside = path.join(h.temp, 'elsewhere')
  await Promise.all([mkdir(child), mkdir(outside)])
  await writeFile(path.join(child, 'inside.md'), 'inside')
  await writeFile(path.join(outside, 'private.md'), 'outside')
  const iterate = Dir.prototype[Symbol.asyncIterator]
  let replaced = false
  Dir.prototype[Symbol.asyncIterator] = function () {
    if (this.path === child && !replaced) {
      replaced = true
      renameSync(child, path.join(h.root, 'moved'))
      symlinkSync(outside, child, 'dir')
    }
    return iterate.call(this)
  }
  try { await assert.rejects(h.entries('resources'), err => ['PACKAGE_LINK', 'PACKAGE_CHANGED'].includes(err.code)) }
  finally { Dir.prototype[Symbol.asyncIterator] = iterate }
  assert.ok(replaced)
})

test('reads installed Electron ASAR directories and files using their virtual metadata', async t => {
  if (!process.versions.electron || !process.resourcesPath) return t.skip('Requires a packaged Electron installation')
  const root = path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
  if (!await access(path.join(root, 'package.json')).then(() => true, () => false)) return t.skip('Requires the installed DSH archive')
  const lib = { list: async () => ({ items: [{ package: { id: 'host', root } }] }) }
  const read = (relative, directory) => browsePackage(lib, { cwd: tmpdir() }, 'host', { path: relative }, directory, new AbortController().signal)
  const page = await read('', true)
  assert.ok(page.entries.some(entry => entry.name === 'package.json'))
  const metadata = await read('package.json', false)
  assert.equal(metadata.kind, 'text')
  assert.equal(JSON.parse(metadata.content).name, '@deepseek-ai/dsh')
})

test('limits flat skills to their entry and canonical skill directories to their own files', async t => {
  const h = await fixture(t)
  const flat = path.join(h.root, 'flat.md')
  const sharedEntry = path.join(h.root, 'SKILL.md')
  const dir = path.join(h.root, 'member')
  const packedEntry = path.join(dir, 'SKILL.md')
  const linkedEntry = path.join(dir, 'alias.md')
  const linkedDir = path.join(h.temp, 'linked-member')
  await mkdir(dir)
  await Promise.all([[flat, 'flat'], [sharedEntry, 'shared'], [packedEntry, 'entry'], [path.join(dir, 'notes.md'), 'notes']]
    .map(([target, content]) => writeFile(target, content)))
  await symlink(flat, linkedEntry, 'file')
  await symlink(dir, linkedDir, 'dir')
  const base = root => ({ kind: 'directory', path: root })
  h.items.push(
    { id: 'flat', path: flat, resourceBase: base(h.root) },
    { id: 'shared', path: sharedEntry, resourceBase: base(h.root), sourceDirectoryPath: h.root },
    { id: 'member', path: packedEntry, resourceBase: base(dir), sourceDirectoryPath: h.root },
    { id: 'alias', path: linkedEntry, resourceBase: base(dir) },
    { id: 'aliased-dir', path: packedEntry, resourceBase: base(linkedDir) },
    { id: 'outside', path: flat, resourceBase: base(dir) },
    { id: 'outside-source', path: flat, resourceBase: base(h.root), sourceDirectoryPath: dir },
    { id: 'virtual', path: flat, resourceBase: { kind: 'virtual', description: 'fixture' } },
  )
  const read = (id, relative, directory = false, context = h.context, offset = 0) =>
    browseSkill(h.library, context, id, { path: relative, offset, root: h.temp }, directory, h.signal)
  for (const [id, name] of [['flat', 'flat.md'], ['shared', 'SKILL.md']]) {
    const files = await read(id, '', true)
    assert.equal(files.root, h.root)
    assert.equal(files.entryPath, name)
    assert.equal(files.canBrowse, false)
    assert.deepEqual(files.entries.map(entry => entry.name), [name])
    assert.deepEqual((await read(id, '', true, h.context, 1)).entries, [])
    assert.equal((await read(id, name)).content, id)
    await assert.rejects(read(id, 'member', true), { code: 'RESOURCE_NOT_FOUND' })
    await assert.rejects(read(id, 'member/SKILL.md'), { code: 'RESOURCE_NOT_FOUND' })
  }
  const member = await read('member', '', true)
  assert.equal(member.root, dir)
  assert.equal(member.canBrowse, true)
  assert.equal(member.entryPath, 'SKILL.md')
  assert.equal((await read('member', 'notes.md')).content, 'notes')
  await assert.rejects(read('member', 'alias.md'), { code: 'PACKAGE_LINK' })
  await assert.rejects(read('member', '../flat.md'), { code: 'INVALID_PACKAGE_PATH' })
  await assert.rejects(read('member', 'SKILL.md', false, { ...h.context, agent: {} }), { code: 'NO_LOCAL_FILE' })
  for (const id of ['alias', 'aliased-dir', 'outside', 'outside-source', 'virtual']) await assert.rejects(read(id, '', true), { code: 'NO_LOCAL_FILE' })
})
