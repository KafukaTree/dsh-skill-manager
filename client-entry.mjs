import { createManagerApi } from './client-bridge.mjs'
import { packageDocumentLink } from './document-link.mjs'
import brandIcon from './icon.svg'
import { workspaceProjection } from './mode-view.mjs'
import { stylesheet } from './styles.mjs'
import { mountManager } from './ui.mjs'
import { name as packageName } from './package.json'
import zh from './locale/zh.json'
import en from './locale/en.json'

const panelId = 'dsh-skill-manager'

// Preserve a skill's source metadata without letting the closing YAML marker become a Markdown heading.
function renderableMarkdown(source) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/u.exec(source)
  if (!header || !/^(?:name|description)[ \t]*:/mu.test(header[1])) return source
  let fence = '```'
  for (const [run] of header[0].matchAll(/`+/gu)) {
    if (run.length >= fence.length) fence = '`'.repeat(run.length + 1)
  }
  return `${fence}yaml\n${header[0]}\n${fence}\n${source.slice(header[0].length)}`
}

window.__ModuleLoader__.load({
  id: packageName,
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { DetailDocument, MarkdownDelegateProvider, useDetailDocumentLabels } = require('@deepseek-ai/dsh-client-ui-primitives/client')

    function ManagerDocument({ view, t }) {
      const { target, markdown, options } = view
      const labels = useDetailDocumentLabels({
        title: options.label, loading: t('document.loading'), retry: t('document.retry'),
        copy: t('document.copy'), copied: t('document.copied'), codeBlock: t('document.codeBlock'),
        wrap: t('document.wrap'), unwrap: t('document.unwrap'), footnotes: t('document.footnotes'),
      })
      const openFile = React.useMemo(() => options.onOpenFile && (destination => {
        const path = packageDocumentLink(options.filePath, destination)
        if (path) options.onOpenFile(path)
      }), [options])
      React.useLayoutEffect(() => {
        const region = target.querySelector('[data-detail-document] > [role="region"]')
        if (region) options.onReady?.(region)
      }, [target, options])
      return React.createElement(MarkdownDelegateProvider, { openFile },
        React.createElement(DetailDocument, { state: { status: 'found', markdown }, labels }))
    }

    function SidebarIcon({ size }) {
      return React.createElement('span', {
        'aria-hidden': true,
        style: {
          display: 'block', width: size, height: size, transform: 'scale(1.3)',
          backgroundColor: 'currentColor', mask: `url(${JSON.stringify(brandIcon)}) center / contain no-repeat`,
        },
      })
    }

    return {
      inject: ['slots', 'locale', 'connection', 'layout', 'uiWorkspace', 'sessions', 'conversation'],
      apply(ctx) {
        // Keep the last management view for this plugin instance even if its panel unmounts.
        let savedSelection = { workspaceId: '', presetId: '' }
        const preferences = {}
        ctx.effect(() => ctx.locale.register(panelId, {
          zh: { title: zh.meta.title, document: zh.document }, en: { title: en.meta.title, document: en.document },
        }), 'skill-manager: panel labels')
        const t = ctx.locale.bind(panelId)

        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshPlugin = panelId
          style.textContent = stylesheet
          document.head.append(style)
          return () => style.remove()
        }, 'skill-manager: stylesheet')

        function ManagerPanel({ useWorkspaces }) {
          const container = React.useRef(null)
          const [view, setView] = React.useState(null)
          const [selection, setSelection] = React.useState(() => savedSelection)
          const pendingFocus = React.useRef(null)
          const workspaceKey = useWorkspaces(workspaceProjection)
          const workspaces = React.useMemo(() => JSON.parse(workspaceKey), [workspaceKey])
          const workspaceId = workspaces.some(workspace => workspace.id === selection.workspaceId) ? selection.workspaceId : ''
          const { presetId } = selection
          const renderMarkdown = React.useCallback((target, markdown, options) => {
            const next = { target, markdown: renderableMarkdown(markdown), options }
            setView(next)
            return () => setView(active => active === next ? null : active)
          }, [])
          React.useEffect(() => {
            const lifetime = new AbortController()
            const api = createManagerApi(ctx, { workspaceId, presetId }, container.current, lifetime.signal)
            const focus = pendingFocus.current
            pendingFocus.current = null
            let dispose
            try {
              dispose = mountManager(container.current, api, renderMarkdown, {
                workspaceId, presetId, workspaces, preferences, focus,
                onChange({ workspaceId, presetId, focus }) {
                  savedSelection = { workspaceId, presetId }
                  pendingFocus.current = focus
                  setSelection(savedSelection)
                },
              })
            } catch (error) {
              lifetime.abort()
              throw error
            }
            return () => {
              try { dispose() } finally { lifetime.abort() }
            }
          }, [workspaceId, presetId, workspaces, renderMarkdown])

          return React.createElement(React.Fragment, null,
            React.createElement('div', {
              ref: container, 'data-dsh-skill-manager': '',
              style: { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' },
            }),
            view && createPortal(React.createElement(ManagerDocument, { view, t }), view.target))
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: panelId, locale: panelId,
        }, ManagerPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panelId, order: 40, label: () => t('title'), locale: panelId,
        }, SidebarIcon))
      },
    }
  },
})
