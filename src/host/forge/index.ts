// @ts-nocheck
// Forge registry: chooses the ForgePort implementation for a workspace project
// so the core never imports a platform adapter (design §8 module boundary).
import { createGithubForge } from './github.ts'
import { createGiteaForge } from './gitea.ts'
import { createGitlabForge } from './gitlab.ts'
import { createGiteeForge } from './gitee.ts'
import { defaultApiUrl } from '../../config.ts'

/**
 * @param {Function} runCommand host command runner (gh)
 * @param {(ref: string) => Promise<string|undefined>} resolveCredential
 * @returns {(binding: object) => object} ForgePort for the binding, cached per project.
 */
export function createForgeRegistry(runCommand, resolveCredential) {
  const cache = new Map()
  return function forgeFor(binding) {
    const project = binding?.project ?? { forge: 'github' }
    const command = binding?.policy?.ghCommand || 'gh'
    const proxy = binding?.policy?.proxy
    const key = `${project.forge}:${project.host}:${project.apiUrl ?? ''}:${project.tokenRef ?? ''}:${command}:${proxy ? JSON.stringify(proxy) : ''}`
    if (cache.has(key)) return cache.get(key)
    let forge
    if (project.forge === 'gitea') {
      forge = createGiteaForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitea', project.host),
        token: () => resolveCredential(project.tokenRef),
        proxy,
      })
    } else if (project.forge === 'gitlab') {
      forge = createGitlabForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitlab', project.host),
        token: () => resolveCredential(project.tokenRef),
        proxy,
      })
    } else if (project.forge === 'gitee') {
      forge = createGiteeForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitee', project.host),
        token: () => resolveCredential(project.tokenRef),
        proxy,
      })
    } else {
      forge = createGithubForge(runCommand, { command, proxy })
    }
    cache.set(key, forge)
    return forge
  }
}

/** Refs that hold a PR/MR head commit, per platform, in fetch order. */
export function reviewHeadRefs(project, number) {
  if (!number) return []
  if (project?.forge === 'gitlab') return [`refs/merge-requests/${number}/head`]
  // GitHub, Gitea and Gitee all expose refs/pull/<n>/head (Gitee verified by
  // ls-remote).
  return [`refs/pull/${number}/head`]
}
