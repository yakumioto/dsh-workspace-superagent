// Reading the directories of the host's registered workspaces.
//
// A workspace record names its directories through the default environment
// (DSH 0.4: `workspace.defaultEnvironmentId` plus
// `workspaceRegistry.environments.mainDirectory`). Older hosts exposed the
// directory on the workspace itself (`workspace.path`). Both shapes read the
// same plain `{ id, path, title }` list the configuration page expects.
//
// @module @yakumioto/dsh-workspace-superagent/util/workspace-path

/** One workspace record, in whichever shape the host exposes it. */
interface WorkspaceRecord {
  id?: unknown
  path?: unknown
  title?: unknown
  defaultEnvironmentId?: unknown
}

/** The `workspaceRegistry` service as far as this module reads it. */
export interface WorkspaceRegistry {
  list?(): readonly WorkspaceRecord[] | undefined
  environments?: {
    mainDirectory?(environmentId: string): string | undefined
  }
}

/** One workspace directory as the configuration page reads it. */
export interface RegisteredWorkspace {
  id: string
  path: string
  title: string
}

/** The main directory of one registered workspace, whichever host shape it has. */
export function workspaceDirectory(registry: WorkspaceRegistry | undefined, workspace: WorkspaceRecord | undefined): string | undefined {
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  const environmentId = workspace?.defaultEnvironmentId
  if (environmentId === undefined || environmentId === null || environmentId === '') return undefined
  try {
    const directory = registry?.environments?.mainDirectory?.(String(environmentId))
    return typeof directory === 'string' && directory !== '' ? directory : undefined
  } catch {
    return undefined
  }
}

/** The registered workspaces as the plain `{ id, path, title }` list the page reads. */
export function registeredWorkspaces(registry: WorkspaceRegistry | undefined): RegisteredWorkspace[] {
  let list: unknown = []
  try { list = registry?.list?.() ?? [] } catch { list = [] }
  if (!Array.isArray(list)) return []
  return list
    .map((workspace: WorkspaceRecord | undefined) => ({
      id: workspace?.id,
      path: workspaceDirectory(registry, workspace),
      title: typeof workspace?.title === 'string' ? workspace.title : '',
    }))
    .filter((item): item is RegisteredWorkspace =>
      typeof item.id === 'string' && item.id !== '' && typeof item.path === 'string' && item.path !== '')
}
