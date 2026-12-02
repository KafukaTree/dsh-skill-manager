import { problem, readRegular } from './import-files.mjs'
import { verifyResource } from './package-files.mjs'

function canReveal(controller) {
  const desktop = controller.workspaceDesktop?.()
  return desktop ? desktop.available && desktop.fileManager !== null : controller.canOpenWorkspacePath()
}

async function canOpenMarkdown(entry, signal) {
  const { bytes } = await readRegular(entry.target, 4096, true)
  await verifyResource(entry, signal)
  let prefix
  try { prefix = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }) }
  catch { return false }
  return !!prefix && !/[\u0000-\u0008\u000e-\u001f\u007f]/u.test(prefix) && !/^(#!|\[Desktop Entry\])/u.test(prefix)
}

async function applicationsFor(controller, entry, signal) {
  const applications = await controller.workspacePathApplications?.({ path: entry.target }, signal) ?? []
  await verifyResource(entry, signal)
  return applications.map(({ id, name, default: isDefault }) => ({ id, name, isDefault }))
}

export async function openOptions(controller, resource, signal) {
  const result = { archived: resource?.files.archived ?? false, applications: [], canReveal: false }
  if (!resource || result.archived || !controller.canOpenWorkspacePath()) return result
  const { entry } = resource
  result.canReveal = canReveal(controller)
  if (!await canOpenMarkdown(entry, signal)) return result
  try {
    result.applications = await applicationsFor(controller, entry, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (error.code === 'gateway/bad-request') result.canReveal = false
    else if (error.code !== 'gateway/internal') throw error
  }
  return result
}

export async function openSkillItem(controller, resource, kind, applicationId, signal) {
  if (!resource) throw problem('NO_LOCAL_FILE', '此技能没有可打开的本地 Markdown 说明。')
  if (resource.files.archived) throw problem('ARCHIVED_RESOURCE', '此技能位于应用归档中，请在 DSH 中查看文件。')
  const { entry } = resource
  if (!controller.canOpenWorkspacePath() || (kind === 'directory' && !canReveal(controller))) {
    throw problem('OPEN_UNAVAILABLE', '当前主机没有可用的桌面文件打开服务。')
  }
  const request = { path: entry.target }
  if (kind === 'directory') {
    request.action = 'reveal'
  } else {
    if (!await canOpenMarkdown(entry, signal)) throw problem('NO_LOCAL_FILE', '技能说明的内容不是可打开的 Markdown 文本。')
    if (applicationId !== undefined) {
      const applications = await applicationsFor(controller, entry, signal)
      if (!applications.some(application => application.id === applicationId)) {
        throw problem('APPLICATION_UNAVAILABLE', '此应用已无法打开该文件，请重新查看可用应用。')
      }
      request.application = applicationId
    }
  }
  await verifyResource(entry, signal)
  return controller.openWorkspacePath(request, signal)
}
