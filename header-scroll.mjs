const partSelectors = ['[data-part="heading"]', '[data-part="actions"]', '.sm-ui-tabs']

function snapshot(header, elements) {
  const frame = header.getBoundingClientRect()
  return {
    height: frame.height,
    parts: elements.map(element => {
      const box = element.getBoundingClientRect()
      return { x: box.left - frame.left, y: box.top - frame.top, width: box.width, height: box.height }
    }),
  }
}

/** Keep the list's resting height while the same buttons and tabs move into the sticky row. */
export function attachHeaderScroll(scroller, header, signal) {
  if (signal.aborted) return
  const doc = header.ownerDocument
  const win = doc.defaultView
  const list = header.parentElement
  const elements = partSelectors.map(selector => header.querySelector(selector))
  if (!list || elements.some(element => !element)) return

  const bar = doc.createElement('div')
  bar.className = 'sm-ui-header-bar'
  const spacer = doc.createElement('div')
  spacer.setAttribute('aria-hidden', 'true')
  header.before(bar, spacer)
  bar.append(header)

  let resting, compact, travel
  let pending = 0
  let lastOffset = -1

  function paint() {
    if (!resting || list.hidden) return
    const offset = Math.min(travel, Math.max(0, scroller.scrollTop))
    if (offset === lastOffset) return
    lastOffset = offset
    bar.toggleAttribute('data-compact', offset >= travel)
    bar.style.setProperty('--sm-header-paint', `${Math.max(compact.height, resting.height - offset)}px`)
    elements.forEach((element, index) => {
      const from = resting.parts[index]
      const to = compact.parts[index]
      const progress = Math.min(1, offset / Math.max(1, Math.abs(to.y - from.y)))
      const x = from.x + (to.x - from.x) * progress
      const y = from.y + (to.y - from.y) * progress
      const width = from.width + (to.width - from.width) * progress
      element.style.setProperty('--sm-header-position', `${x}px ${y}px`)
      element.style.setProperty('--sm-header-width', `${width}px`)
    })
  }

  function measure() {
    pending = 0
    if (signal.aborted || list.hidden || !scroller.clientWidth) return
    // The native header includes the classic scrollbar in its centering width. The list does not.
    bar.style.setProperty('--sm-header-viewport', `${scroller.offsetWidth}px`)
    bar.style.setProperty('--sm-header-available', `${scroller.clientWidth}px`)

    const probe = header.cloneNode(true)
    probe.removeAttribute('data-sm-header-live')
    probe.removeAttribute('data-window-drag')
    probe.setAttribute('data-sm-header-probe', '')
    probe.setAttribute('aria-hidden', 'true')
    probe.inert = true
    for (const node of probe.querySelectorAll('[id]')) node.removeAttribute('id')
    probe.style.inlineSize = `${header.getBoundingClientRect().width}px`
    bar.append(probe)
    try {
      const copies = partSelectors.map(selector => probe.querySelector(selector))
      resting = snapshot(probe, copies)
      probe.setAttribute('data-compact', '')
      compact = snapshot(probe, copies)
    } finally {
      probe.remove()
    }

    const heading = resting.parts[0]
    compact.parts[0] = { ...heading, y: -heading.height }
    travel = Math.max(1, resting.height - compact.height,
      ...resting.parts.map((from, index) => Math.abs(compact.parts[index].y - from.y)))
    // The spacer preserves list flow without pulling a tall sticky box upward at the end of a short window.
    spacer.style.height = `${resting.height}px`
    scroller.style.setProperty('--sm-header-scroll-padding', `${compact.height + 8}px`)
    header.setAttribute('data-sm-header-live', '')
    lastOffset = -1
    paint()
  }

  function scheduleMeasure() {
    if (!pending && !signal.aborted) pending = win.requestAnimationFrame(measure)
  }

  const resize = new win.ResizeObserver(scheduleMeasure)
  resize.observe(scroller)
  const changes = new win.MutationObserver(scheduleMeasure)
  changes.observe(header, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'aria-busy'] })
  changes.observe(list, { attributes: true, attributeFilter: ['hidden'] })
  changes.observe(list.parentElement, { attributes: true, attributeFilter: ['data-view'] })
  // A loaded system font or the macOS traffic-light inset can change without resizing the scrollport.
  for (let ancestor = scroller.parentElement; ancestor; ancestor = ancestor.parentElement) {
    changes.observe(ancestor, { attributes: true, attributeFilter: ['style', 'class', 'data-platform', 'data-sidebar-collapsed'] })
  }
  scroller.addEventListener('scroll', paint, { passive: true, signal })
  win.addEventListener('resize', scheduleMeasure, { signal })
  doc.fonts?.addEventListener('loadingdone', scheduleMeasure, { signal })
  signal.addEventListener('abort', () => {
    resize.disconnect()
    changes.disconnect()
    win.cancelAnimationFrame(pending)
    scroller.style.removeProperty('--sm-header-scroll-padding')
    header.removeAttribute('data-sm-header-live')
    for (const element of elements) {
      element.style.removeProperty('--sm-header-position')
      element.style.removeProperty('--sm-header-width')
    }
    bar.replaceWith(header)
    spacer.remove()
  }, { once: true })
  measure()
}
