import { crc32 } from 'node:zlib'
import yauzl from 'yauzl'
import { checkPath, checkSize, ignoredResource, ImportFiles, limits, problem } from './import-files.mjs'

export async function readArchive(bytes, signal) {
  const files = new ImportFiles()
  try {
    const archive = await yauzl.fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true })
    checkSize(archive.entryCount, limits.entries)
    for await (const entry of archive.eachEntry()) {
      signal?.throwIfAborted()
      const directory = entry.fileName.endsWith('/')
      const name = directory ? entry.fileName.slice(0, -1) : entry.fileName
      checkPath(name)
      const mode = entry.externalFileAttributes >>> 16
      const kind = mode & 0o170000
      if (entry.isEncrypted() || (entry.externalFileAttributes & 0x400) || (kind && kind !== (directory ? 0o040000 : 0o100000)) || (directory && entry.uncompressedSize)) {
        throw problem('UNSAFE_ARCHIVE', `归档中包含链接、特殊文件或加密项：${name}`)
      }
      if (ignoredResource(name)) continue
      const record = files.reserve(name, directory, entry.uncompressedSize, Boolean(mode & 0o111))
      if (directory) continue
      const stream = await archive.openReadStreamPromise(entry)
      const content = Buffer.alloc(entry.uncompressedSize)
      let offset = 0
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        checkSize(offset + chunk.length, content.length)
        chunk.copy(content, offset)
        offset += chunk.length
      }
      if (offset !== content.length || crc32(content) !== entry.crc32) throw problem('INVALID_ARCHIVE', `文件校验失败：${name}`)
      record.bytes = content
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (['UNSAFE_PATH', 'UNSAFE_ARCHIVE', 'SIZE_LIMIT', 'INVALID_ARCHIVE'].includes(error.code)) throw error
    throw problem('INVALID_ARCHIVE', `无法读取 ZIP 技能包。${error.message}`)
  }
  return [...files.nodes.values()]
}
