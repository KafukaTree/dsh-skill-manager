// The browser stages the same sizes the Host accepts from disk or an archive.
export const limits = Object.freeze({
  entries: 1024,
  file: 16 * 1024 ** 2,
  bundle: 64 * 1024 ** 2,
  archive: 32 * 1024 ** 2,
  header: 256 * 1024,
  depth: 32,
  rootEntries: 4096,
})
