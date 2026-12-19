// GitHub ForgePort over the `gh` CLI. The CLI owns authentication (its stored
// login, never the model's context); every method returns plain data or throws
// with a redacted message.
import { redact } from '../util/redact.js'

function parseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

export function createGithubForge(run, { command = 'gh' } = {}) {
  async function gh(args, options = {}) {
    const result = await run([command, ...args], options)
    if (result.code !== 0) {
      throw new Error(redact(`gh ${args[0]} failed (${result.code}): ${(result.stderr || result.stdout || '').trim().slice(0, 400)}`))
    }
    return result.stdout
  }

  return {
    async whoami() {
      const data = parseJson(await gh(['api', 'user']))
      return data?.login ?? null
    },

    async createIssue(repo, { title, body, labels = [] }) {
      const args = ['api', `repos/${repo}/issues`, '-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`]
      for (const label of labels) args.push('-f', `labels[]=${label}`)
      const data = parseJson(await gh(args))
      if (!data?.number) throw new Error('GitHub issue create returned no number')
      return { number: data.number, url: data.html_url ?? data.url }
    },

    async searchIssues(repo, query) {
      const out = await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', query, '--json', 'number,title,url,state,body', '--limit', '20'])
      return parseJson(out) ?? []
    },

    async getIssue(repo, number) {
      const out = await gh(['issue', 'view', String(number), '--repo', repo, '--json', 'number,title,url,state,body,labels,updatedAt,closedAt'])
      return parseJson(out)
    },

    async createPr(repo, { head, base, title, body }) {
      const data = parseJson(await gh(['api', `repos/${repo}/pulls`, '-X', 'POST', '-f', `head=${head}`, '-f', `base=${base}`, '-f', `title=${title}`, '-f', `body=${body}`]))
      if (!data?.number) throw new Error('GitHub PR create returned no number')
      return { number: data.number, url: data.html_url ?? data.url, headSha: data.head?.sha }
    },

    async findPrForBranch(repo, branch) {
      const out = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--json', 'number,url,state,headRefName,headRefOid', '--limit', '5'])
      return parseJson(out) ?? []
    },

    async viewPr(repo, number) {
      const out = await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'number,title,url,state,merged,headRefName,headRefOid,baseRefName,body,updatedAt'])
      return parseJson(out)
    },

    async comment(repo, number, body) {
      const data = parseJson(await gh(['api', `repos/${repo}/issues/${number}/comments`, '-X', 'POST', '-f', `body=${body}`]))
      return { id: data?.id, url: data?.html_url }
    },
  }
}
