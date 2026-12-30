// @ts-nocheck
// Reading the directories of the host's registered workspaces.
//
// A workspace record names its directories through the default environment
// (DSH 0.4: `workspace.defaultEnvironmentId` plus
// `workspaceRegistry.environments.mainDirectory`). Older hosts exposed the
// directory on the workspace itself (`workspace.path`). Both shapes read the
// same plain `{ id, path, title }` list the configuration page expects.
//
// @module @yakumioto/dsh-workspace-superagent/util/workspace-path

/** The main directory of one registered workspace, whichever host shape it has. */
export function workspaceDirectory(registry, workspace) {
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  const environmentId = workspace?.defaultEnvironmentId
  if (environmentId === undefined || environmentId === null || environmentId === '') return undefined
  try {
    const directory = registry?.environments?.mainDirectory?.(environmentId)
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/** The registered workspaces as the plain `{ id, path, title }` list the page reads. */
export function registeredWorkspaces(registry) {
  let list = []
  try { list = registry?.list?.() ?? [] } catch { list = [] }
  if (!Array.isArray(list)) return []
  return list
    .map(workspace => ({
      id: workspace?.id,
      path: workspaceDirectory(registry, workspace),
      title: typeof workspace?.title === 'string' ? workspace.title : '',
    }))
    .filter(item => typeof item.id === 'string' && item.id !== '' && typeof item.path === 'string' && item.path !== '')
}
