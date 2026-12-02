import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild-wasm'

const project = fileURLToPath(new URL('../', import.meta.url))

await build({
  absWorkingDir: project,
  entryPoints: ['client-entry.mjs'],
  outfile: path.join(project, 'client.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  loader: { '.css': 'text', '.svg': 'dataurl' },
  charset: 'utf8',
  legalComments: 'inline',
  banner: { js: '// Generated from the plugin sources and the approved Pen design. See LICENSE-lucide.txt.' },
})
