// MarkdownDelegate passes decoded file destinations. Resolve them only within the current package.
export function packageDocumentLink(documentPath, destination) {
  if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/\/)|[\\\u0000-\u001f\u007f]/iu.test(destination)) return
  const parts = destination.startsWith('/') ? [] : documentPath.split('/').slice(0, -1)
  for (const part of destination.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return
      parts.pop()
    } else parts.push(part)
  }
  return parts.length ? parts.join('/') : undefined
}
