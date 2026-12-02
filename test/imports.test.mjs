import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { createImports } from '../imports.mjs'
import { withSkillWriteLock } from '../import-commit.mjs'
import { deriveFamily, FAMILY_MARKER, parseFamilyMarker } from '../import-family.mjs'
import { limits, parseSkillMetadata } from '../import-files.mjs'

const md = (name, description = 'Import fixture', body = 'Do the task.') => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`
const code = expected => error => error.code === expected
const local = target => ({ type: 'local', path: target })

async function fixture(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'dsh-import-test-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = path.join(base, 'home'), root = path.join(base, 'library'), project = path.join(base, 'project')
  await Promise.all([mkdir(home), mkdir(root), mkdir(project)])
  const api = createImports({ home })
  t.after(() => api.dispose())
  return { base, root, home, project, api, directory: { id: 'test', path: root, writable: true, kind: 'custom' } }
}

async function put(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

// Build small ZIPs with controlled central-directory metadata. These tests do
// not depend on a system zip executable or a separate packaging dependency.
function zip(entries) {
  const localParts = [], directory = []
  let offset = 0
  for (const item of entries) {
    const name = Buffer.from(item.path), bytes = Buffer.from(item.bytes || ''), compressed = deflateRawSync(bytes)
    const checksum = item.crc ?? crc32(bytes), size = item.size ?? bytes.length
    const header = Buffer.alloc(30), record = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4)
    header.writeUInt16LE(8, 8); header.writeUInt32LE(checksum, 14)
    header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(size, 22); header.writeUInt16LE(name.length, 26)
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x0314, 4); record.writeUInt16LE(20, 6)
    record.writeUInt16LE(8, 10); record.writeUInt32LE(checksum, 16); record.writeUInt32LE(compressed.length, 20)
    record.writeUInt32LE(size, 24); record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(((item.mode ?? (item.path.endsWith('/') ? 0o040755 : 0o100644)) * 0x10000) >>> 0, 38)
    record.writeUInt32LE(offset, 42)
    localParts.push(header, name, compressed); directory.push(record, name)
    offset += header.length + name.length + compressed.length
  }
  const records = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(records.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, records, end])
}

test('reads native YAML fields and rejects malformed or incompatible invocation options', () => {
  const text = '---\r\nname: hello-2\r\ndescription: >-\r\n  提取决定：\r\n  负责人和日期。\r\nmetadata:\r\n  name: shadow\r\nuser-invocable: OFF\r\ndisable-model-invocation: 1\r\n---\r\nBody'
  assert.deepEqual(parseSkillMetadata(text), { name: 'hello-2', description: '提取决定： 负责人和日期。' })
  for (const invalid of [md('../../wrong'), md('valid', '42'), 'preamble\n' + md('valid'), '---\nmetadata:\n  name: shadow\ndescription: test\n---', md('a').replace('name: a', 'name: a\nname: b'), md('a').replace('name: a', 'name: a\nuserInvocable: false'), md('a').replace('name: a', 'name: a\nuser-invocable: maybe')]) {
    assert.throws(() => parseSkillMetadata(invalid), code('INVALID_SKILL'))
  }
})

test('flat preview snapshots bytes and has a retryable, target-bound receipt', async t => {
  const { api, base, root, directory } = await fixture(t)
  const original = md('meeting-notes', '"A: B"')
  const file = await put(path.join(base, 'Download.MD'), original)
  const preview = await api.preview(local(file))
  assert.equal(preview.description, 'A: B'); assert.equal(preview.format, 'markdown')
  assert.equal(preview.entry, 'meeting-notes.md'); assert.equal(preview.targetRelativePath, 'meeting-notes.md')
  assert.deepEqual(preview.files, ['meeting-notes.md']); assert.deepEqual(await readdir(root), [])
  await writeFile(file, md('changed'))
  const first = await api.commit({ token: preview.token, directory })
  assert.equal(first.path, path.join(root, preview.entry)); assert.equal(first.replaced, false)
  assert.equal(await readFile(first.path, 'utf8'), original)
  assert.deepEqual(await api.commit({ token: preview.token, directory }), first)
  await assert.rejects(api.commit({ token: preview.token, directory: { ...directory, id: 'elsewhere' } }), code('PREVIEW_EXPIRED'))
  await assert.rejects(api.commit({ directory }), code('PREVIEW_EXPIRED'))
  const other = await api.preview(local(file))
  assert.deepEqual(await api.commit({ token: other.token, conflict: 'cancel' }), { cancelled: true })
  await assert.rejects(api.commit({ token: other.token, directory }), code('PREVIEW_EXPIRED'))
})

test('folder import preserves resources, empty directories, executable flags and layout', async t => {
  const { api, base, directory } = await fixture(t)
  const folder = path.join(base, 'download')
  await put(path.join(folder, 'SKILL.md'), md('layout')); await mkdir(path.join(folder, 'empty'))
  const script = await put(path.join(folder, 'scripts', 'task'), Buffer.from([0, 255, 128, 9]))
  await chmod(script, 0o755); await put(path.join(folder, '.git', 'config'), 'do not copy')
  const preview = await api.preview(local(folder))
  assert.equal(preview.entry, 'SKILL.md'); assert.equal(preview.targetRelativePath, 'layout/SKILL.md')
  assert.deepEqual(preview.files, ['SKILL.md', 'scripts/task'])
  const receipt = await api.commit({ token: preview.token, directory })
  assert.equal(receipt.path, path.join(directory.path, 'layout', 'SKILL.md'))
  const target = path.dirname(receipt.path)
  assert.deepEqual(await readFile(path.join(target, 'scripts/task')), Buffer.from([0, 255, 128, 9]))
  if (process.platform !== 'win32') assert.ok((await stat(path.join(target, 'scripts/task'))).mode & 0o100)
  assert.deepEqual(await readdir(path.join(target, 'empty')), [])
  assert.deepEqual((await readdir(target)).sort(), ['SKILL.md', 'empty', 'scripts'])
  await symlink(script, path.join(folder, 'extra'))
  await assert.rejects(api.preview(local(folder)), code('UNSAFE_PATH'))
})

test('both compressed extensions accept root or wrapped skills and validate every member before writing', async t => {
  const { base, api, directory } = await fixture(t)
  for (const [extension, prefix, name] of [['skill', 'download/', 'pack-a'], ['zip', '', 'pack-b']]) {
    const file = await put(path.join(base, `data.${extension}`), zip([
      { path: `${prefix}SKILL.md`, bytes: md(name) }, { path: `${prefix}assets/empty/` },
      { path: `${prefix}run`, bytes: Buffer.from([42, 0, 240]), mode: 0o100755 },
      { path: '__MACOSX/._source', bytes: 'metadata' },
    ]))
    const preview = await api.preview(local(file))
    assert.equal(preview.format, 'archive'); assert.equal(preview.entry, 'SKILL.md')
    assert.deepEqual(preview.files, ['SKILL.md', 'run'])
    const receipt = await api.commit({ token: preview.token, directory })
    assert.deepEqual(await readFile(path.join(path.dirname(receipt.path), 'run')), Buffer.from([42, 0, 240]))
    assert.deepEqual(await readdir(path.join(path.dirname(receipt.path), 'assets/empty')), [])
  }
  const main = { path: 'a/SKILL.md', bytes: md('ok') }
  for (const addition of [
    { path: '../outside' }, { path: '/absolute' }, { path: 'a\\other' }, { path: 'a/file:stream' },
    { path: 'a/link', bytes: '../somewhere', mode: 0o120777 }, { path: 'a/sKILL.md' },
    { path: 'a/SKILL.md/file' },
    { path: 'a/big', size: limits.file + 1 }, { path: 'a/bad-crc', bytes: 'source', crc: 0 },
  ]) {
    const file = await put(path.join(base, 'rejected.skill'), zip([main, addition]))
    await assert.rejects(api.preview(local(file)), failure => ['UNSAFE_PATH', 'UNSAFE_ARCHIVE', 'INVALID_ARCHIVE', 'SIZE_LIMIT'].includes(failure.code), addition.path)
  }
  assert.deepEqual((await readdir(directory.path)).sort(), ['pack-a', 'pack-b'])
})

test('local folders, extracted wrappers, ZIP and .skill preserve the same family with its shared files', async t => {
  const { api, base, directory } = await fixture(t)
  const origin = path.join(base, 'source', 'field-kit')
  const disabled = md('format-report', 'Format reports').replace('name: format-report', 'name: format-report\ndisable-model-invocation: yes\nuser-invocable: false')
  const contents = {
    'README.md': '# Field Kit\n\nTools for observation and reporting.\n',
    'docs/guide.md': 'shared instructions', 'LICENSE': 'license', 'assets/icon.bin': Buffer.from([0, 255, 190]),
    'skills/observe/SKILL.md': md('observe'), 'skills/report/SKILL.md': disabled,
    'skills/report/references/sample/SKILL.md': md('resource'), 'automations/other/skills/helper/SKILL.md': md('ancillary'),
  }
  for (const [relative, content] of Object.entries(contents)) await put(path.join(origin, relative), content)
  await mkdir(path.join(origin, 'empty'))
  const expectFiles = Object.keys(contents).sort()
  for (const [index, variant] of ['folder', 'extracted-wrapper', 'zip', 'skill'].entries()) {
    const prefix = variant === 'zip' ? 'field-kit-main/' : ''
    const request = variant === 'folder' ? origin : variant === 'extracted-wrapper' ? path.dirname(origin) : await put(path.join(base, `download.${variant}`), zip([
      ...Object.entries(contents).map(([file, bytes]) => ({ path: prefix + file, bytes })), { path: prefix + 'empty/' },
    ]))
    const target = { ...directory, path: path.join(directory.path, `test-${index}`) }
    await mkdir(target.path)
    const preview = await api.preview(local(request))
    assert.equal(preview.kind, 'family'); assert.equal(preview.name, 'Field Kit'); assert.equal(preview.description, 'Tools for observation and reporting.')
    assert.equal(preview.entry, 'README.md'); assert.equal(preview.targetRelativePath, 'field-kit'); assert.deepEqual(preview.files, expectFiles)
    assert.deepEqual(preview.members.map(({ name, entry }) => [name, entry]), [['observe', 'skills/observe/SKILL.md'], ['format-report', 'skills/report/SKILL.md']])
    assert.deepEqual(preview.members[1].invocation, { modelInvocable: false, userInvocable: false })
    // An RPC client never gets mutable references into the preview token.
    preview.family.id = '../changed'; preview.members[1].entry = 'wrong.md'
    const result = await api.commit({ token: preview.token, directory: target, enabled: false })
    assert.deepEqual(await readdir(target.path), ['field-kit']); assert.equal(result.familyRoot, path.join(target.path, 'field-kit'))
    assert.equal(result.path, path.join(result.familyRoot, 'README.md')); assert.equal(result.family.enabled, false); assert.equal(result.enabled, false)
    for (const [relative, data] of Object.entries(contents)) assert.deepEqual(await readFile(path.join(result.familyRoot, relative)), Buffer.from(data))
    assert.deepEqual(await readdir(path.join(result.familyRoot, 'empty')), [])
    assert.equal(result.members[1].path, path.join(result.familyRoot, 'skills/report/SKILL.md'))
    const marker = parseFamilyMarker(await readFile(path.join(result.familyRoot, FAMILY_MARKER), 'utf8'))
    assert.equal(marker.enabled, false); assert.equal(marker.id, 'field-kit'); assert.equal(marker.source.label, path.basename(request))
    assert.deepEqual(marker.members.map(item => item.entry), ['skills/observe/SKILL.md', 'skills/report/SKILL.md'])
    const restarted = createImports(); t.after(() => restarted.dispose())
    const later = await restarted.preview(local(result.familyRoot))
    assert.equal(later.family.enabled, false); assert.deepEqual(later.members.map(item => item.invocation), result.members.map(item => item.invocation))
    assert.deepEqual(later.files, expectFiles)
  }
})

test('separates native skill attachments, plain sibling families and ambiguous membership', async t => {
  const { api, base, directory } = await fixture(t)
  const single = path.join(base, 'single')
  await put(path.join(single, 'SKILL.md'), md('ordinary'))
  await put(path.join(single, 'examples/more/SKILL.md'), md('example'))
  await put(path.join(single, 'references/SKILL.md'), 'example without YAML')
  await put(path.join(single, 'scripts/reusable/SKILL.md'), md('script'))
  await put(path.join(single, 'examples/skills/x/SKILL.md'), md('nested-example'))
  const legacy = await api.preview(local(single))
  assert.equal(legacy.family, undefined); assert.equal(legacy.entry, 'SKILL.md'); assert.equal(legacy.files.length, 5)

  const bundle = path.join(base, 'plain-kit')
  await put(path.join(bundle, 'a/SKILL.md'), md('one')); await put(path.join(bundle, 'b/SKILL.md'), md('two'))
  await put(path.join(bundle, 'a/assets/manual/SKILL.md'), md('nested')); await put(path.join(bundle, 'docs/examples/SKILL.md'), 'sample')
  const family = await api.preview(local(bundle))
  assert.equal(family.targetRelativePath, 'plain-kit'); assert.equal(family.entry, 'a/SKILL.md'); assert.deepEqual(family.members.map(item => item.name), ['one', 'two'])
  await api.commit({ token: family.token, conflict: 'cancel' }); assert.deepEqual(await readdir(directory.path), [])
  await put(path.join(bundle, 'b/SKILL.md'), md('one'))
  await assert.rejects(api.preview(local(bundle)), code('INVALID_FAMILY'))
  await put(path.join(bundle, 'b/SKILL.md'), md('two'))
  await put(path.join(bundle, FAMILY_MARKER), '{}')
  await assert.rejects(api.preview(local(bundle)), code('INVALID_FAMILY'))
  assert.deepEqual(await readdir(directory.path), [])
})

test('family replacement confirms the whole target and carries forward restricted member policies', async t => {
  const { api, base, directory } = await fixture(t)
  const source = path.join(base, 'my-kit')
  const policy = md('one', 'old').replace('name: one', 'name: one\ndisable-model-invocation: yes\nuser-invocable: false')
  await put(path.join(source, 'a/SKILL.md'), policy); await put(path.join(source, 'b/SKILL.md'), md('two'))
  await put(path.join(source, 'README.md'), '# My Kit\n')
  const initial = await api.preview(local(source))
  const old = await api.commit({ token: initial.token, directory, enabled: false })
  const next = path.join(source, 'new-path/SKILL.md')
  await rm(path.join(source, 'a'), { recursive: true }); await put(next, md('one', 'new description', 'updated body'))
  await put(path.join(source, 'c/SKILL.md'), md('three').replace('name: three', 'name: three\nuser-invocable: false'))
  const preview = await api.preview(local(source))
  const args = { token: preview.token, directory, conflict: 'replace' }
  await assert.rejects(api.commit(args), error => error.code === 'CONFLICT' && error.existingPath === old.familyRoot && error.targetPath === old.familyRoot)
  await put(path.join(old.familyRoot, 'shared-edited.txt'), 'concurrent user edit')
  await assert.rejects(api.commit(args), code('CONFLICT'))
  assert.equal(await readFile(path.join(old.familyRoot, 'a/SKILL.md'), 'utf8'), policy)
  await put(next, 'source changed after preview')
  if (process.platform === 'win32') {
    await assert.rejects(api.commit(args), code('ATOMIC_REPLACE_UNAVAILABLE')); return
  }
  const saved = await api.commit(args)
  assert.equal(saved.replaced, true); assert.equal(saved.family.enabled, false)
  assert.deepEqual(saved.members.find(item => item.name === 'one').invocation, { modelInvocable: false, userInvocable: false })
  assert.deepEqual(saved.members.find(item => item.name === 'three').invocation, { modelInvocable: true, userInvocable: false })
  const installed = await readFile(path.join(saved.familyRoot, 'new-path/SKILL.md'), 'utf8')
  assert.match(installed, /updated body/); assert.equal(parseSkillMetadata(installed).description, 'new description')
  assert.deepEqual(parseSkillMetadata(installed, { invocation: true }).invocation, { modelInvocable: false, userInvocable: false })
  assert.deepEqual((await readdir(directory.path)).sort(), ['my-kit']); assert.equal(parseFamilyMarker(await readFile(path.join(saved.familyRoot, FAMILY_MARKER), 'utf8')).enabled, false)
  saved.members[0].name = 'altered'; assert.notEqual((await api.commit(args)).members[0].name, 'altered')
  await assert.rejects(api.commit({ ...args, enabled: true }), code('ALREADY_SAVED'))

  const replay = await api.preview(local(saved.familyRoot))
  const stored = { ...parseFamilyMarker(await readFile(path.join(saved.familyRoot, FAMILY_MARKER), 'utf8')), extra: { keep: true } }
  await put(path.join(saved.familyRoot, FAMILY_MARKER), JSON.stringify(stored))
  const other = { ...directory, path: path.join(base, 'another') }; await mkdir(other.path)
  const preserved = await api.preview(local(saved.familyRoot))
  const reimported = await api.commit({ token: preserved.token, directory: other, enabled: true })
  assert.equal(reimported.family.enabled, true)
  assert.deepEqual(parseFamilyMarker(await readFile(path.join(reimported.familyRoot, FAMILY_MARKER), 'utf8')).extra, { keep: true })
  assert.equal(reimported.members.find(item => item.name === 'one').invocation.modelInvocable, false)
  await api.commit({ token: replay.token, conflict: 'cancel' })
})

test('a family rejects unrelated target directories and unsafe or incomplete persisted manifests', async t => {
  const { api, base, directory } = await fixture(t)
  const source = path.join(base, 'checked')
  await put(path.join(source, 'skills/a/SKILL.md'), md('a')); await put(path.join(source, 'skills/b/SKILL.md'), md('b'))
  const incoming = await api.preview(local(source))
  await put(path.join(directory.path, 'checked/notes.md'), 'unrelated')
  await assert.rejects(api.commit({ token: incoming.token, directory, conflict: 'replace' }), code('TARGET_OCCUPIED'))
  assert.equal(await readFile(path.join(directory.path, 'checked/notes.md'), 'utf8'), 'unrelated')
  const valid = { version: 1, id: 'checked', name: 'Checked', description: 'Two skills', entry: 'skills/a/SKILL.md', enabled: false,
    source: { format: 'folder', label: 'checked' }, members: [{ name: 'a', entry: 'skills/a/SKILL.md' }, { name: 'b', entry: 'skills/b/SKILL.md' }] }
  for (const marker of [ { ...valid, members: [{ name: 'a', entry: '../SKILL.md' }, valid.members[1]] }, { ...valid, entry: 'missing.md' },
    { ...valid, members: [valid.members[0], { ...valid.members[1], name: 'wrong' }]}, { ...valid, members: [valid.members[0], { name: 'x', entry: 'other/SKILL.md' }] } ]) {
    await put(path.join(source, FAMILY_MARKER), JSON.stringify(marker))
    await assert.rejects(api.preview(local(source)), error => ['INVALID_FAMILY','UNSAFE_PATH'].includes(error.code))
  }
  assert.throws(() => deriveFamily([{ path: FAMILY_MARKER.toUpperCase(), bytes: Buffer.from('{}') }]), code('INVALID_FAMILY'))
})

test('discovers six tool scopes, surfaces invalid entries, binds selections to their source', async t => {
  const { api, home, project } = await fixture(t)
  await mkdir(path.join(project, '.git')); const cwd = path.join(project, 'nested/app'); await mkdir(cwd, { recursive: true })
  let saved
  for (const [tool, config] of Object.entries({ claude: '.claude', codex: '.agents', gemini: '.gemini' })) {
    for (const scope of ['user', 'project']) {
      const root = path.join(scope === 'user' ? home : project, config, 'skills')
      await put(path.join(root, 'named-differently/SKILL.md'), md(`${tool}-${scope}`))
      await put(path.join(root, 'broken.md'), 'missing YAML')
      const request = { type: 'tool', tool, scope, cwd }
      const result = await api.candidates(request)
      assert.equal(result.sourcePath, root); assert.equal(result.warnings.length, 1); assert.equal(result.items.length, 1)
      const [item] = result.items
      assert.equal(item.name, `${tool}-${scope}`); assert.equal(item.format, 'folder')
      const preview = await api.preview({ ...request, id: item.id })
      assert.equal(preview.sourcePath, path.join(root, 'named-differently'))
      if (!saved) saved = { ...request, id: item.id }
      else await assert.rejects(api.preview({ ...request, id: saved.id }), code('CANDIDATE_EXPIRED'))
    }
  }
  const changed = path.join(home, '.claude/skills/named-differently/SKILL.md')
  await writeFile(changed, md('different'))
  await assert.rejects(api.preview(saved), code('SOURCE_CHANGED'))
})

test('external tool catalogs offer an extracted family as one candidate alongside individual skills', async t => {
  const { api, directory, home } = await fixture(t)
  const provider = { type: 'tool', tool: 'claude', scope: 'user' }
  const providerRoot = path.join(home, '.claude/skills')
  const root = path.join(providerRoot, 'research-kit')
  await put(path.join(root, 'README.md'), '# Research Kit\n\nGather and summarize.')
  await put(path.join(root, 'skills/data/SKILL.md'), md('collect'))
  await put(path.join(root, 'skills/report/SKILL.md'), md('summarize'))
  await put(path.join(root, 'docs/guide.txt'), 'shared')
  await put(path.join(providerRoot, 'individual/SKILL.md'), md('individual'))
  await put(path.join(providerRoot, 'individual/examples/nested/SKILL.md'), md('example'))
  const found = await api.candidates(provider)
  assert.deepEqual(found.warnings, []); assert.equal(found.items.length, 2)
  const item = found.items.find(item => item.kind === 'family'); assert.equal(item.memberCount, 2); assert.equal(item.name, 'Research Kit')
  assert.equal(item.instructionPath, path.join(root, 'README.md'))
  const solo = await api.preview({ ...provider, id: found.items.find(item => item.name === 'individual').id })
  assert.equal(solo.family, undefined); assert.equal(solo.files.length, 2)
  const preview = await api.preview({ ...provider, id: item.id })
  assert.equal(preview.kind, 'family'); assert.equal(preview.entry, 'README.md'); assert.equal(preview.members.length, 2)
  const saved = await api.commit({ token: preview.token, directory }); assert.equal(await readFile(path.join(saved.familyRoot, 'docs/guide.txt'), 'utf8'), 'shared')
  await put(path.join(root, 'skills/report/SKILL.md'), md('changed'))
  await assert.rejects(api.preview({ ...provider, id: item.id }), code('SOURCE_CHANGED'))

  const codexRoot = path.join(home, '.agents/skills')
  await mkdir(codexRoot, { recursive: true })
  const copy = await api.preview(local(saved.familyRoot)); await api.commit({ token: copy.token, directory: { ...directory, path: codexRoot }, enabled: false })
  const codex = { type: 'tool', tool: 'codex', scope: 'user' }
  const registered = await api.candidates(codex); assert.equal(registered.items.length, 1); assert.equal(registered.items[0].memberCount, 2)
  assert.equal((await api.preview({ ...codex, id: registered.items[0].id })).family.enabled, false)
})

test('requires confirmation of the exact duplicate contents and destination, including aliases', async t => {
  const { api, base, directory } = await fixture(t)
  const source = await put(path.join(base, 'download.md'), md('repeat', 'new'))
  const preview = await api.preview(local(source))
  const alternate = await put(path.join(directory.path, 'alias', 'SKILL.md'), md('repeat', 'old'))
  const accessory = await put(path.join(directory.path, 'alias', 'assets', 'template'), 'one')
  const replace = { token: preview.token, directory, conflict: 'replace' }
  await assert.rejects(api.commit(replace), error => error.code === 'CONFLICT' && error.existingPath === alternate)
  const secondRoot = path.join(base, 'other'); await mkdir(secondRoot)
  await put(path.join(secondRoot, 'repeat.md'), md('repeat', 'another'))
  await assert.rejects(api.commit({ ...replace, directory: { ...directory, path: secondRoot, id: 'other' } }), code('CONFLICT'))
  await assert.rejects(api.commit(replace), code('CONFLICT'))
  await writeFile(accessory, 'edited since confirmation')
  await assert.rejects(api.commit(replace), code('CONFLICT'))
  assert.equal(await readFile(accessory, 'utf8'), 'edited since confirmation')
  const saved = await api.commit(replace)
  assert.equal(saved.path, path.join(directory.path, 'repeat.md')); assert.equal(saved.replaced, true)
  assert.deepEqual(await readdir(directory.path), ['repeat.md'])
  assert.equal(await readFile(saved.path, 'utf8'), md('repeat', 'new'))
})

test('protects unrelated files, occupied directories, symlinks and ambiguous duplicates', async t => {
  const { api, base, root, directory } = await fixture(t)
  const file = await put(path.join(base, 'doc.md'), md('same'))
  const { token } = await api.preview(local(file))
  const target = await put(path.join(root, 'same.md'), 'user notes')
  await assert.rejects(api.commit({ token, directory, conflict: 'replace' }), code('TARGET_OCCUPIED'))
  assert.equal(await readFile(target, 'utf8'), 'user notes')
  await writeFile(target, md('different'))
  await assert.rejects(api.commit({ token, directory }), code('TARGET_OCCUPIED'))
  await writeFile(target, md('same'))
  await put(path.join(root, 'alias.md'), md('same'))
  await assert.rejects(api.commit({ token, directory }), code('TARGET_OCCUPIED'))
  const outside = path.join(base, 'private'); await mkdir(outside)
  const alias = path.join(base, 'linked-destination'); await symlink(outside, alias)
  await assert.rejects(api.commit({ token, directory: { ...directory, path: alias } }), code('INVALID_TARGET'))
  assert.deepEqual(await readdir(outside), [])
  const bundle = path.join(base, 'folder'); await put(path.join(bundle, 'SKILL.md'), md('occupied'))
  await mkdir(path.join(root, 'occupied'))
  const another = await api.preview(local(bundle))
  await assert.rejects(api.commit({ token: another.token, directory }), code('TARGET_OCCUPIED'))
  assert.deepEqual(await readdir(path.join(root, 'occupied')), [])
})

test('serializes simultaneous single-file and folder imports and releases failed policy-edit locks', async t => {
  const { api, base, home, directory } = await fixture(t)
  const second = createImports({ home }); t.after(() => second.dispose())
  const file = await put(path.join(base, 'download.md'), md('shared'))
  const folder = path.join(base, 'folder'); await put(path.join(folder, 'SKILL.md'), md('shared'))
  const [a, b] = await Promise.all([api.preview(local(file)), second.preview(local(folder))])
  const results = await Promise.allSettled([api.commit({ token: a.token, directory }), second.commit({ token: b.token, directory })])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected').reason.code, 'CONFLICT')
  assert.equal((await readdir(directory.path)).length, 1)
  await assert.rejects(withSkillWriteLock(directory.path, 'shared', () => { throw Error('fixture') }), /fixture/)
  assert.equal(await withSkillWriteLock(directory.path, 'shared', () => 123), 123)
})

test('creates missing personal roots only through a trusted writable target', async t => {
  const { api, base, home } = await fixture(t)
  const file = await put(path.join(base, 'one.md'), md('first'))
  const { token } = await api.preview(local(file)); const root = path.join(home, '.dsh', 'skills')
  await assert.rejects(api.commit({ token, directory: { id: 'custom', path: root, writable: true, kind: 'custom' } }), code('INVALID_TARGET'))
  await assert.rejects(api.commit({ token, directory: { id: 'default', path: root, writable: false, kind: 'personal' } }), code('INVALID_TARGET'))
  await api.commit({ token, directory: { id: 'default', path: root, writable: true, kind: 'personal' } })
  assert.deepEqual(await readdir(root), ['first.md'])
})

test('expires tokens without writing and reclaims disposed sessions', async t => {
  const { api, base, directory } = await fixture(t)
  const { token } = await api.preview(local(await put(path.join(base, 'one.md'), md('one'))))
  const later = Date.now() + 16 * 60 * 1000
  t.mock.method(Date, 'now', () => later)
  await assert.rejects(api.commit({ token, directory }), code('PREVIEW_EXPIRED'))
  const again = await api.preview(local(path.join(base, 'one.md')))
  api.dispose()
  await assert.rejects(api.commit({ token: again.token, directory }), code('PREVIEW_EXPIRED'))
  assert.deepEqual(await readdir(directory.path), [])
})

function repository({ ref = 'main', link = false, truncated = false, rateLimited = false } = {}) {
  const revision = 'a'.repeat(40), skillsTree = 'b'.repeat(40), oneTree = 'c'.repeat(40), twoTree = 'd'.repeat(40)
  const api = 'https://api.github.com/repos/public/examples', raw = `https://raw.githubusercontent.com/public/examples/${revision}/`
  const files = new Map([
    ['skills/download/SKILL.md', Buffer.from(md('remote-skill', '"Quoted remote: description"'))],
    ['skills/download/bin/tool', Buffer.from([255, 0, 1, 2])],
    ['skills/other/SKILL.md', Buffer.from(md('other'))], ['skills/invalid/SKILL.md', Buffer.from('missing fields')],
  ])
  function blob(file) {
    const bytes = files.get(file)
    return { path: file, type: 'blob', mode: file.endsWith('/tool') ? '100755' : '100644', size: bytes.length,
      sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), url: 'https://invalid.example/ignored' }
  }
  const dir = (path, sha) => ({ path, type: 'tree', mode: '040000', sha })
  const tree = [dir('skills', skillsTree), dir('skills/download', oneTree), dir('skills/other', twoTree), ...[...files.keys()].map(blob)]
  if (link) tree.push({ path: 'skills/download/linked', type: 'blob', mode: '120000', size: 6, sha: '1'.repeat(40) })
  let current = revision
  const requests = []
  const json = object => new Response(JSON.stringify(object), { headers: { 'content-type': 'application/json' } })
  async function fetch(url, options) {
    const destination = new URL(url)
    assert.ok(['api.github.com', 'raw.githubusercontent.com'].includes(destination.hostname))
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit')
    assert.deepEqual(Object.keys(options.headers), ['Accept']); assert.ok(options.signal instanceof AbortSignal)
    requests.push(url)
    if (rateLimited) return new Response('', { status: 429 })
    if (url === api) return json({ private: false, default_branch: ref })
    if (url.startsWith(`${api}/commits/`)) {
      assert.equal(options.headers.Accept, 'application/vnd.github.sha')
      return decodeURIComponent(url.slice(`${api}/commits/`.length)) === ref ? new Response(current) : new Response('', { status: 422 })
    }
    if (url === `${api}/git/trees/${revision}`) return json({ tree: [dir('skills', skillsTree)] })
    if (url === `${api}/git/trees/${skillsTree}`) return json({ tree: [dir('download', oneTree), dir('other', twoTree)] })
    if (url.endsWith('?recursive=1')) {
      const prefix = url.includes(oneTree) ? 'skills/download/' : url.includes(skillsTree) ? 'skills/' : ''
      return json({ truncated, tree: tree.filter(item => item.path.startsWith(prefix)).map(item => ({ ...item, path: item.path.slice(prefix.length) })) })
    }
    if (url.startsWith(raw)) {
      const bytes = files.get(decodeURIComponent(url.slice(raw.length)))
      if (bytes) return new Response(bytes)
    }
    throw Error(`unexpected fixture request ${url}`)
  }
  return { revision, files, requests, fetch, advance() { current = 'f'.repeat(40) } }
}

test('public GitHub listing reads real YAML and stages only the selected immutable subtree', async t => {
  const { home, directory } = await fixture(t), repo = repository()
  const api = createImports({ home, fetch: repo.fetch }); t.after(() => api.dispose())
  const source = { type: 'github', url: 'https://github.com/public/examples' }
  const found = await api.candidates(source)
  assert.deepEqual(found.items.map(item => item.name), ['remote-skill', 'other'])
  assert.equal(found.items[0].path, 'skills/download'); assert.equal(found.warnings.length, 1)
  assert.equal(found.items[0].description, 'Quoted remote: description')
  repo.advance()
  const preview = await api.preview({ ...source, id: found.items[0].id })
  assert.equal(preview.revision, repo.revision); assert.deepEqual(preview.files, ['SKILL.md', 'bin/tool'])
  const imported = await api.commit({ token: preview.token, directory })
  assert.deepEqual(await readFile(path.join(path.dirname(imported.path), 'bin/tool')), repo.files.get('skills/download/bin/tool'))
  await assert.rejects(api.preview({ ...source, url: 'https://github.com/another/repo', id: found.items[0].id }), code('CANDIDATE_EXPIRED'))
  const fetched = repo.requests.filter(url => url.includes('raw.githubusercontent.com'))
  assert.ok(fetched.every(url => url.includes(repo.revision))); assert.equal(fetched.length, 4)
})

test('GitHub subtree URLs resolve slash-containing branches, tags and a single direct preview', async t => {
  for (const ref of ['feature/review', 'v1.2.3']) {
    const repo = repository({ ref })
    const api = createImports({ fetch: repo.fetch }); t.after(() => api.dispose())
    const source = { type: 'github', url: `https://github.com/public/examples/tree/${ref}/skills/download` }
    const preview = await api.preview(source)
    assert.equal(preview.name, 'remote-skill'); assert.equal(preview.ref, ref)
    assert.deepEqual(preview.files, ['SKILL.md', 'bin/tool'])
    assert.ok(repo.requests.some(url => url.endsWith(`commits/${encodeURIComponent(ref)}`)))
    assert.ok(!repo.requests.some(url => url.includes('raw.githubusercontent.com') && url.includes('/other/')))
  }
})

test('rejects foreign hosts, truncation, special Git entries and HTTP quotas without a destination write', async t => {
  const { directory } = await fixture(t)
  let calls = 0
  const denied = createImports({ fetch() { calls++; throw Error('unexpected network') } }); t.after(() => denied.dispose())
  for (const url of ['http://github.com/org/repo', 'https://github.com@other.example/x/y', 'https://user@github.com/org/repo', 'https://github.com:8123/org/repo', 'https://example.net/org/repo', 'file:///etc/passwd', 'https://github.com/org/repo/issues']) {
    await assert.rejects(denied.candidates({ type: 'github', url }), code('INVALID_URL'))
  }
  assert.equal(calls, 0)
  for (const [config, expected] of [[{ link: true }, 'UNSAFE_PATH'], [{ truncated: true }, 'SIZE_LIMIT'], [{ rateLimited: true }, 'GITHUB_HTTP']]) {
    const api = createImports({ fetch: repository(config).fetch }); t.after(() => api.dispose())
    await assert.rejects(api.preview({ type: 'github', url: 'https://github.com/public/examples/tree/main/skills/download' }), code(expected))
  }
  assert.deepEqual(await readdir(directory.path), [])
})
