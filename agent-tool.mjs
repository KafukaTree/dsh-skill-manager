import { hostRequire } from './library.mjs'

const { defineTool, ToolArgsError } = hostRequire('@deepseek-ai/dsh-tools')
const pageSize = 20
const descriptionLimit = 320

function requireCurrentAgent(ctx, exec) {
  exec.signal.throwIfAborted()
  const agent = exec.agent
  if (!agent?.session || ctx.agents.get(agent.id) !== agent) {
    throw new Error('技能查询需要当前正在运行的 Agent。')
  }
  return agent
}

// Only the native catalog on the *current model surface* is an input. Old
// catalog messages removed by compaction and text in ordinary messages are not.
function publishedCatalog(session) {
  const message = session.deriveMessages().findLast(message =>
    message.role === 'user' && message.source?.kind === 'skill-catalog')
  const source = message?.source
  if (source?.form !== 'catalog' || !Array.isArray(source.entries)) return undefined
  return source
}

// The native catalog normalizes whitespace and may replace a suffix with three
// dots. A changed description becomes eligible when the Agent sees it published.
function matchesPublished(current, published) {
  if (typeof current !== 'string' || typeof published !== 'string') return false
  const normalized = current.replaceAll(/\s+/g, ' ').trim()
  return normalized === published || (published.endsWith('...') && normalized.length > published.length
    && normalized.startsWith(published.slice(0, -3)))
}

function catalogPage(snapshot, published, query, offset) {
  const current = new Map(snapshot.skills.map(skill => [skill.name, skill.description]))
  const visible = new Set()
  const skills = []
  let total = 0
  for (const entry of published?.entries ?? []) {
    if (typeof entry?.name !== 'string' || visible.has(entry.name)
        || !matchesPublished(current.get(entry.name), entry.description)) continue
    visible.add(entry.name)
    // Reuse the published description. The model's preset may truncate it more
    // strictly than the source provider, and searches must honor that limit too.
    if (!entry.name.toLowerCase().includes(query) && !entry.description.toLowerCase().includes(query)) continue
    total += 1
    if (total <= offset || skills.length === pageSize) continue
    const description = entry.description.length > descriptionLimit
      ? `${entry.description.slice(0, descriptionLimit - 1)}…` : entry.description
    skills.push({ name: entry.name, description })
  }
  const nextOffset = offset + pageSize
  return {
    skills,
    total,
    ...(nextOffset < total ? { nextOffset } : {}),
    complete: snapshot.complete === true && published?.incomplete !== true && visible.size === current.size,
  }
}

export function registerAgentTool(ctx, library) {
  const tool = defineTool({
    name: 'skill_manager',
    description: '查询当前会话已公开的技能名称和简介，或刷新目录。读取技能说明使用原生 skill 工具。',
    parameters: {
      action: { type: 'string', enum: ['list', 'refresh'], required: true },
      query: { type: 'string', description: '按名称或简介筛选，最多 160 个字符。' },
      offset: { type: 'integer', description: '续页时使用上次返回的 nextOffset。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          skills: { type: 'array', required: true, items: {
            type: 'object', additionalProperties: false,
            properties: { name: { type: 'string', required: true }, description: { type: 'string', required: true } },
          } },
          total: { type: 'integer', required: true },
          nextOffset: { type: 'integer' },
          complete: { type: 'boolean', required: true, description: '为 false 时，目录仍在发现或等待会话发布更新。' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ action, query = '', offset = 0, ...other }, exec) {
      if (Object.keys(other).length) throw new ToolArgsError(['仅支持 action、query 和 offset。'])
      if (query.length > 160 || !Number.isSafeInteger(offset) || offset < 0) {
        throw new ToolArgsError(['筛选文字最多 160 个字符，续页位置须为非负安全整数。'])
      }
      const agent = requireCurrentAgent(ctx, exec)
      const { signal } = exec
      // A program-only root exposes its entry instead of its bindings here.
      // Nesting alone does not prove that the calling step can use `skill`.
      const skill = ctx.tools.get('skill', agent)
      const checkScope = () => {
        requireCurrentAgent(ctx, exec)
        if (!skill || ctx.tools.get('skill', agent) !== skill || (exec.toolStep && !exec.toolStep.declares(skill))) {
          throw new Error('当前会话未提供原生技能工具。')
        }
      }
      checkScope()
      let cwd, snapshot
      try {
        cwd = await ctx.workingDirectory.ensure(agent, signal)
        checkScope()
        snapshot = await library.modelCatalog(cwd, agent, { refresh: action === 'refresh', signal })
      } catch (error) {
        signal.throwIfAborted()
        throw new Error('当前会话的技能目录暂时无法读取，请重新查询。', { cause: error })
      }
      checkScope()
      if (ctx.workingDirectory.get(agent.session) !== cwd) throw new Error('会话工作目录已改变，请重新查询。')
      return catalogPage(snapshot, publishedCatalog(agent.session), query.trim().toLowerCase(), offset)
    },
  })
  return ctx.tools.register({ ...tool, parameters: { ...tool.parameters, additionalProperties: false } })
}
