import { execFile } from 'node:child_process'
import { rename } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { problem } from './import-files.mjs'

const requireHost = createRequire(import.meta.url)
const execute = promisify(execFile)
const unavailable = () => problem('ATOMIC_REPLACE_UNAVAILABLE', '当前系统或目标磁盘不支持原子发布此工具包。请更换保存位置后重试，原工具包已保留。')

// Load only from the running application's own installation. Never resolve a
// native library relative to the selected package, target or working directory.
function hostRename() {
  const install = process.env.DSH_INSTALL_DIR
  const modules = []
  if (install && path.isAbsolute(install)) {
    modules.push(path.join(install, 'node_modules'))
    if (path.basename(install) === 'dsh' && path.basename(path.dirname(install)) === '@deepseek-ai') modules.push(path.dirname(path.dirname(install)))
  }
  if (process.resourcesPath && path.isAbsolute(process.resourcesPath)) modules.unshift(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules'))
  const platform = `${process.platform}-${process.arch}`
  for (const root of modules) {
    const libraries = [path.join(root, 'koffi')]
    if (root.includes(`${path.sep}app.asar${path.sep}`)) {
      const unpacked = root.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
      libraries.push(path.join(unpacked, '@koromix', `koffi-${platform}`, `${process.platform}_${process.arch}`, 'koffi.node'))
    }
    for (const library of libraries) {
      try {
        const ffi = requireHost(library)
        const libc = ffi.load(null)
        const rename = process.platform === 'darwin'
          ? libc.func('int renamex_np(const char *src, const char *dst, unsigned int flags)')
          : libc.func('int renameat2(int oldfd, const char *src, int newfd, const char *dst, unsigned int flags)')
        return (src, dst, swap) => {
          const result = process.platform === 'darwin' ? rename(src, dst, swap ? 2 : 4) : rename(-100, src, -100, dst, swap ? 2 : 1)
          return result === 0 ? 0 : ffi.errno()
        }
      } catch { /* The CLI distribution may omit the desktop's native FFI. */ }
    }
  }
  return null
}

// CLI-only fallback: one fixed libc call via the system's isolated Python.
// Paths are separate argv values and the environment has no loader overrides.
const python = [
  'import ctypes, os, sys',
  'lib = ctypes.CDLL(None, use_errno=True)',
  'src, dst = map(os.fsencode, sys.argv[1:3])',
  'swap = sys.argv[3] == "swap"',
  'if sys.platform == "darwin":',
  '    result = lib.renamex_np(src, dst, 2 if swap else 4)',
  'else:',
  '    result = lib.renameat2(-100, src, -100, dst, 2 if swap else 1)',
  'if result != 0: sys.exit(ctypes.get_errno())',
].join('\n')

let native
export async function publishFamily(source, destination, swap) {
  if (process.platform === 'win32' && !swap) return rename(source, destination)
  if (!['darwin', 'linux'].includes(process.platform)) throw unavailable()
  if (native === undefined) native = hostRename()
  let errno
  if (native) errno = native(source, destination, swap)
  else {
    try {
      await execute('/usr/bin/python3', ['-I', '-S', '-c', python, source, destination, swap ? 'swap' : 'new'], {
        cwd: '/', env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, maxBuffer: 4096,
      })
      return
    } catch (error) { errno = error.code }
  }
  if (!errno) return
  if ([17, 39, 66].includes(errno)) throw problem('TARGET_OCCUPIED', `工具包位置已变化：${destination}`)
  if (errno === 2) throw problem('TARGET_CHANGED', '工具包目标已变化，请重新预览。')
  throw unavailable()
}
