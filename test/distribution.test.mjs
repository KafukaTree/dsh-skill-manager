import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { parse } from 'yaml'

test('the published package, Host patch and compiled Client factory resolve the same module', async () => {
  const root = new URL('../', import.meta.url)
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  const patch = parse(await readFile(new URL(manifest.dsh.bundle.patch, root), 'utf8'))
  const registrations = []
  const client = await readFile(new URL(manifest.exports['./client'], root), 'utf8')
  runInNewContext(client, { window: { __ModuleLoader__: { load: entry => registrations.push(entry) } } })

  assert.equal(patch[0].insert[0].name, manifest.name)
  assert.deepEqual(registrations.map(entry => entry.id), [manifest.name])
})
