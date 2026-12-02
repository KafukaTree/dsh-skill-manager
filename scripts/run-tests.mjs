import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Desktop DSH ships its Host libraries inside Electron's application archive.
// Use the same filesystem and module loader for the tests and the running Host.
const executable = process.env.DSH_NODE_EXECUTABLE || process.execPath
const result = spawnSync(executable, ['--test', ...process.argv.slice(2)], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
})

if (result.error) throw result.error
process.exitCode = result.status ?? 1
