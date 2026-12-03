let hintCount = 0

// A skill row shares one description across its status, open button and switch.
export function appendInvocationHint(container, anchor, { open, control } = {}) {
  const hint = container.ownerDocument.createElement('span')
  hint.id = `sm-invocation-hint-${++hintCount}`
  hint.className = 'sm-ui-invocation-hint'
  hint.setAttribute('role', 'tooltip')
  hint.hidden = true
  if (hint.showPopover) hint.popover = 'manual'
  for (const trigger of [anchor, open, control]) {
    if (!trigger) continue
    trigger.dataset.smInvocation = trigger === open ? 'focus' : 'hover'
    trigger.setAttribute('aria-describedby', hint.id)
  }
  container.append(hint)
  return hint
}

export function attachInvocationHints(root, signal) {
  const doc = root.ownerDocument
  const win = doc.defaultView
  const resize = win.ResizeObserver && new win.ResizeObserver(position)
  let hovered, focused, dismissed, active, timer

  function hide() {
    win.clearTimeout(timer)
    if (!active) return
    resize?.disconnect()
    if (active.hint.popover && active.hint.matches(':popover-open')) active.hint.hidePopover()
    active.hint.hidden = true
    active = null
  }

  function dismiss() {
    dismissed = hovered || focused
    hide()
  }

  function position() {
    if (!active) return
    const { anchor, hint } = active
    const bounds = root.getBoundingClientRect()
    const rect = anchor.getBoundingClientRect()
    const left = Math.max(bounds.left, 0) + 8
    const right = Math.min(bounds.right, win.innerWidth) - 8
    const top = Math.max(bounds.top, 0) + 8
    const bottom = Math.min(bounds.bottom, win.innerHeight) - 8
    if (!rect.width || rect.bottom <= top || rect.top >= bottom || rect.right <= left || rect.left >= right) {
      dismiss()
      return
    }
    const gap = 6
    const above = rect.top - top - gap
    const below = bottom - rect.bottom - gap
    hint.style.maxWidth = `${Math.min(360, right - left)}px`
    hint.style.maxHeight = `${Math.max(0, above, below)}px`
    const x = Math.max(left, Math.min((rect.left + rect.right - hint.offsetWidth) / 2, right - hint.offsetWidth))
    const y = above >= hint.offsetHeight || above >= below ? rect.top - gap - hint.offsetHeight : rect.bottom + gap
    const origin = hint.popover ? null : hint.offsetParent?.getBoundingClientRect()
    hint.style.left = `${x - (origin?.left ?? 0)}px`
    hint.style.top = `${y - (origin?.top ?? 0)}px`
  }

  function update() {
    win.clearTimeout(timer)
    const trigger = hovered || focused
    if (trigger !== dismissed) dismissed = null
    if (!trigger) {
      if (active) timer = win.setTimeout(hide, 140)
      return
    }
    if (trigger === dismissed) return
    const hint = doc.getElementById(trigger.getAttribute('aria-describedby'))
    if (!hint) { hide(); return }
    const anchor = trigger.dataset.smInvocation === 'focus' ? hint.parentElement.querySelector('[data-sm-invocation="hover"]') : trigger
    if (active?.hint === hint && (!hint.popover || hint.matches(':popover-open'))) {
      active = { trigger, hint, anchor }
      position()
      return
    }
    hide()
    function show() {
      if (!anchor?.getClientRects().length) return
      active = { trigger, hint, anchor }
      hint.hidden = false
      hint.showPopover?.()
      resize?.observe(root)
      resize?.observe(hint)
      resize?.observe(anchor)
      position()
    }
    if (trigger === focused) show()
    else timer = win.setTimeout(show, 350)
  }

  function trackPointer(event) {
    if (event.pointerType === 'touch') return
    const point = event.type === 'pointerout' ? event.relatedTarget : event.target
    const next = point?.closest && root.contains(point)
      ? (active?.hint.contains(point) ? active.trigger : point.closest('[data-sm-invocation="hover"]'))
      : null
    if (hovered !== next) { hovered = next; update() }
  }
  root.addEventListener('pointerover', trackPointer, { signal })
  root.addEventListener('pointerout', trackPointer, { signal })
  root.addEventListener('focusin', event => {
    focused = event.target.matches('[data-sm-invocation]:focus-visible') ? event.target : null
    if (focused) hovered = null
    update()
  }, { signal })
  root.addEventListener('focusout', event => {
    if (event.target === focused) { focused = null; update() }
  }, { signal })
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !(hovered || focused)) return
    if (active) { event.preventDefault(); event.stopPropagation() }
    dismiss()
  }, { capture: true, signal })
  root.addEventListener('scroll', position, { capture: true, passive: true, signal })
  win.addEventListener('resize', position, { signal })
  win.addEventListener('blur', dismiss, { signal })
  signal.addEventListener('abort', hide, { once: true })
  return dismiss
}
