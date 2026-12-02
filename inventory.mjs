import { matchesSkillState } from './skill-state.mjs'

const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const normalized = value => String(value || '').normalize('NFKC').toLocaleLowerCase()

export function builtinPreview(cards, searching) {
  if (searching || cards.length <= 6) return cards
  return cards.slice(0, 6)
}

function timestamp(value) {
  const time = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(time) ? time : -Infinity
}

// Membership comes from the Host's resolved package, including when only one
// member of that package matches the current search or state filter.
export function indexInventory(items) {
  const packages = new Map()
  for (const item of items) {
    const pkg = item.package
    if (!pkg?.id) continue
    if (!packages.has(pkg.id)) packages.set(pkg.id, { pkg, members: [] })
    packages.get(pkg.id).members.push(item)
  }
  return packages
}

export function inventoryResults(items, packages, { query = '', filter = 'all', sort = 'updated' } = {}) {
  const keyword = normalized(query.trim())
  const cards = []
  const packageCards = new Map()
  let skillCount = 0
  for (const item of items) {
    if (!matchesSkillState(item, filter)) continue
    const bundle = packages.get(item.package?.id)
    const pkg = bundle?.pkg
    const matchesPackage = !!pkg && keyword !== '' && normalized(`${pkg.label}\n${pkg.name}\n${pkg.description || ''}`).includes(keyword)
    if (keyword && !matchesPackage && !normalized(`${item.name}\n${item.description || ''}`).includes(keyword)) continue
    skillCount++
    if (!bundle) { cards.push(item); continue }
    let card = packageCards.get(pkg.id)
    if (!card) {
      card = { kind: 'package', id: pkg.id, name: pkg.label || pkg.name, category: pkg.category || item.category,
        source: item.source, pkg, members: bundle.members, total: bundle.members.length, matched: 0,
        initialQuery: matchesPackage ? '' : query.trim(), initialFilter: filter, updatedAt: -Infinity }
      packageCards.set(pkg.id, card)
      cards.push(card)
    }
    card.matched++
    card.updatedAt = Math.max(card.updatedAt, timestamp(item.updatedAt))
  }
  cards.sort((a, b) => {
    if (sort === 'updated') {
      const difference = timestamp(b.updatedAt) - timestamp(a.updatedAt)
      if (difference) return difference
    }
    const comparison = byName.compare(a.name, b.name)
    return sort === 'za' ? -comparison : comparison
  })
  return { cards, skillCount, packageCount: packageCards.size }
}
