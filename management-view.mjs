import { problem } from './import-files.mjs'

const management = Symbol('skill management view')
const missingPreset = new Set(['agent-preset/not-found', 'agent-preset/invalid', 'agent-preset/no-default'])
const unavailablePreset = () => problem('PRESET_NOT_FOUND', '所选模式已不可用，请刷新模式列表。')

export async function managementSelection(presets, presetId = null, signal, { global = false } = {}) {
  const modes = new Map()
  const warnings = new Set()
  for (const preset of await presets?.list() ?? []) {
    if (typeof preset?.id !== 'string' || !preset.id.trim() || modes.has(preset.id)) continue
    const name = typeof preset.name === 'string' && preset.name.trim() ? preset.name : undefined
    if (preset.broken) warnings.add(modeWarning({ id: preset.id, name }))
    else modes.set(preset.id, { id: preset.id, ...(name && { name }) })
  }
  signal?.throwIfAborted()
  if (presetId !== null && !modes.has(presetId)) throw unavailablePreset()
  return { [management]: { presets, modes, warnings, signal }, presetId, global }
}

export function isManagementSelection(selection) {
  return selection?.[management] !== undefined
}

// Opening a single conversation only needs the first compatible mode. In particular,
// a click in Standard should not mount every other preset or wait for its providers.
export async function findManagementPreset(selection, fallback, matches) {
  const { modes, signal } = selection[management]
  for (const id of new Set([selection.presetId, fallback, ...modes.keys()])) {
    if (!modes.has(id)) continue
    try {
      const accepted = await withManagementScope({ ...selection, presetId: id }, ({ scopes }) => matches(scopes[0].scope, signal))
      if (accepted) return id
    } catch (error) {
      if (error.code !== 'PRESET_NOT_FOUND') throw error
    }
  }
}

function modeWarning(mode) {
  return `模式「${mode.name ?? mode.id}」的技能目录暂时不可用。`
}

export async function withManagementScope(selection, action) {
  const { presets, modes, warnings, signal } = selection[management]
  const { presetId } = selection
  const selected = presetId === null ? undefined : modes.get(presetId)
  const leases = []
  const scopes = []
  const unavailable = new Set()
  try {
    for (const mode of selected ? [selected] : modes.values()) {
      signal?.throwIfAborted()
      let lease
      try { lease = await presets.acquireScope(mode.id) }
      catch (error) {
        if (!missingPreset.has(error.code)) throw error
        if (selected) throw unavailablePreset()
        unavailable.add(mode.id)
        continue
      }
      leases.push(lease)
      scopes.push({ scope: lease.key, mode: { ...mode, source: 'preset' } })
    }
    signal?.throwIfAborted()
    const mode = selected ? { ...selected, source: 'preset' } : { id: null, source: 'all' }
    const notices = selected ? [] : [...warnings, ...Array.from(unavailable, id => modeWarning(modes.get(id)))].sort()
    return await action({
      mode,
      scopes: scopes.length ? scopes : [{ scope: undefined, mode }],
      modes: [...modes.values()].filter(mode => !unavailable.has(mode.id)),
      warnings: notices,
      signal,
    })
  } finally {
    await Promise.all(leases.map(async lease => lease[Symbol.asyncDispose]()))
  }
}

function modeState({ mode, output }, item) {
  const { id, name } = mode
  if (!item) return { id, ...(name && { name }), available: output.complete ? false : null }
  const { enabled, effective, canToggle, toggleReason, invocation, shadowedBy, manualCommand, referencedBy } = item
  return {
    id, ...(name && { name }), available: true, enabled, effective, canToggle, toggleReason, invocation,
    excluded: item.excluded === true, invocationAvailable: item.invocationAvailable !== false,
    shadowedBy, referencedBy, packageEnabled: item.package?.enabled ?? null, manualCommand,
  }
}

function byId(group, key) {
  let members = group.get(key)
  if (!members) { members = new Map(); group.set(key, members) }
  return members
}

function representative(candidates, score) {
  return Array.from(candidates.values()).reduce((best, candidate) => score(candidate) > score(best) ? candidate : best)
}

export function mergeManagementViews(views, { mode, modes, warnings }) {
  const definitions = new Map(), packages = new Map(), directories = new Map(), packageRemovals = new Map()
  for (const current of views) {
    for (const [key, entry] of current.entries) {
      byId(definitions, key).set(current.mode.id, { entry, current })
      if (!entry.item.package) continue
      const members = byId(packages, entry.item.package.id)
      if (!members.has(current.mode.id)) members.set(current.mode.id, { package: entry.item.package, items: [] })
      members.get(current.mode.id).items.push(entry.item)
    }
    for (const directory of current.output.directories) {
      if (!directories.has(directory.id) || directory.writable) directories.set(directory.id, directory)
    }
    for (const [key, removal] of current.packageRemovals) if (!packageRemovals.has(key)) packageRemovals.set(key, removal)
  }

  const modesWithViews = views.filter(current => current.mode.id !== null)
  const packageRows = new Map()
  for (const [key, candidates] of packages) {
    const { package: selected } = representative(candidates, ({ package: pkg }) => (pkg.canToggle ? 2 : 0) + (pkg.canRemove ? 1 : 0))
    packageRows.set(key, {
      ...selected,
      modeStates: modesWithViews.map(current => {
        const value = candidates.get(current.mode.id)
        if (!value) return modeState(current)
        const { enabled, canToggle } = value.package
        return { id: current.mode.id, ...(current.mode.name && { name: current.mode.name }), available: true,
          enabled, canToggle, effective: value.items.some(item => item.effective),
          invocationAvailable: value.items.some(item => item.invocationAvailable !== false),
          excluded: value.items.every(item => item.excluded), packageEnabled: enabled }
      }),
    })
  }

  const entries = new Map()
  for (const [key, candidates] of definitions) {
    const { entry, current } = representative(candidates, ({ entry: { item } }) =>
      (item.canToggle ? 8 : 0) + (item.effective ? 4 : 0) + (item.enabled ? 2 : 0) + (item.canRemove ? 1 : 0))
    const variants = [...candidates.values()].map(({ entry }) => entry.item)
    const item = { ...entry.item,
      enabled: variants.some(item => item.enabled), effective: variants.some(item => item.effective),
      canToggle: variants.some(item => item.canToggle), excluded: variants.every(item => item.excluded),
      invocationAvailable: variants.some(item => item.invocationAvailable !== false),
      modeStates: modesWithViews.map(current => modeState(current, candidates.get(current.mode.id)?.entry.item)),
    }
    if (item.effective) item.shadowedBy = null
    if (item.package) item.package = packageRows.get(item.package.id)
    entries.set(key, { ...entry, item, origin: { item: entry.item, scope: current.scope } })
  }

  const items = Array.from(entries.values(), entry => entry.item).sort((a, b) =>
    a.name.localeCompare(b.name) || Number(b.effective) - Number(a.effective) || a.id.localeCompare(b.id))
  return { entries, packageRemovals, output: {
    items, directories: [...directories.values()], cwd: views[0].output.cwd, mode, modes,
    complete: warnings.length === 0 && views.every(current => current.output.complete),
    warnings: [...new Set([...views.flatMap(current => current.output.warnings), ...warnings])],
  } }
}
