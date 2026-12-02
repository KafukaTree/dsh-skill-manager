import { icon as penIcon } from './design.mjs'

// These symbols are supplied by the DSH theme, including replacement artwork.
// Pen supplies the remaining skill artwork and works in standalone previews.
const symbols = {
  'arrow-left': 'chevron-left-outline-medium',
  'check': 'check-outline-regular',
  'chevron-down': 'chevron-down-outline-regular',
  'chevron-right': 'chevron-right-outline-regular',
  'ellipsis': 'ellipsis-outline-regular',
  'folder': 'folder-close-regular',
  'folder-open': 'folder-open-outline-regular',
  'git-branch': 'branch-outline-regular',
  'plus': 'plus-outline-regular',
  'refresh-cw': 'refresh-outline-regular',
  'search': 'search-outline-regular',
  'x': 'close-outline-medium',
}

export function controlIcon(name, size = 16) {
  const id = `dsw-icon-${symbols[name]}`
  if (name === 'chevron-right' && !document.getElementById(id)) {
    const fallback = penIcon('chevron-down', size)
    fallback.style.transform = 'rotate(-90deg)'
    return fallback
  }
  if (!symbols[name] || !document.getElementById(id)) return penIcon(name, size)

  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('data-icon', id)
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const use = document.createElementNS(namespace, 'use')
  use.setAttribute('href', `#${id}`)
  svg.append(use)
  return svg
}
