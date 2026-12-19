// GitLab REST v4 stub for the stage-3 GitLab harness. It keeps just enough
// state to answer the ForgePort calls and returns GitLab-shaped JSON fields
// (iid, web_url, source_branch, target_branch, sha, merged_at, ...).
import http from 'node:http'

export function createGitlabStub({ token }) {
  const state = { issues: [], mrs: [], notes: [], nextIssue: 1, nextMr: 1, nextNote: 1, requests: [] }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = {}
      try { body = raw ? JSON.parse(raw) : {} } catch {}
      const url = new URL(req.url, 'http://stub')
      const encoded = url.pathname
      const path = decodeURIComponent(encoded)
      state.requests.push({ method: req.method, path, body })
      const send = (status, data) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(data))
      }
      if (!String(req.headers['private-token'] ?? '').includes(token) && !String(req.headers.authorization ?? '').includes(token)) {
        return send(401, { message: '401 Unauthorized' })
      }
      // project path is URL-encoded in `:id`
      // The project path is URL-encoded as one segment; match the encoded form.
      const m = /^\/api\/v4\/projects\/([^/]+)\/(issues|merge_requests|notes)(?:\/(\d+))?(?:\/(notes|merge))?$/.exec(encoded)
      if (!m) {
        if (path === '/api/v4/projects') return send(200, [{ id: 1, path_with_namespace: 'saadmin/sa3gl' }])
        return send(404, { message: '404 Not found' })
      }
      const [, project, kind, id, sub] = m.map(x => x === undefined ? x : decodeURIComponent(x))
      const base = `http://127.0.0.1:${server.address().port}/${project}`
      if (kind === 'issues') {
        if (req.method === 'POST' && !id) {
          const issue = { iid: state.nextIssue++, title: body.title, description: body.description ?? '', state: 'opened', web_url: `${base}/issues/${state.nextIssue - 1}` }
          state.issues.push(issue)
          return send(201, issue)
        }
        if (req.method === 'GET' && !id) return send(200, state.issues)
        const issue = state.issues.find(i => i.iid === Number(id))
        if (!issue) return send(404, { message: '404 Issue Not Found' })
        if (sub === 'notes' && req.method === 'POST') {
          const note = { id: state.nextNote++, body: body.body, web_url: `${base}/issues/${id}#note_${state.nextNote - 1}` }
          state.notes.push({ ...note, target: 'issue', iid: Number(id) })
          return send(201, note)
        }
        return send(200, issue)
      }
      if (kind === 'merge_requests') {
        if (req.method === 'GET' && !id) {
          const branch = url.searchParams.get('source_branch')
          return send(200, state.mrs.filter(mr => !branch || mr.source_branch === branch))
        }
        if (req.method === 'POST' && !id) {
          const mr = {
            iid: state.nextMr++, title: body.title, description: body.description ?? '', state: 'opened',
            source_branch: body.source_branch, target_branch: body.target_branch,
            sha: body.headSha ?? 'sha', merged_at: null, web_url: `${base}/merge_requests/${state.nextMr - 1}`,
            updated_at: new Date().toISOString(),
          }
          state.mrs.push(mr)
          return send(201, mr)
        }
        const mr = state.mrs.find(x => x.iid === Number(id))
        if (!mr) return send(404, { message: '404 Merge Request Not Found' })
        if (sub === 'notes' && req.method === 'POST') {
          const note = { id: state.nextNote++, body: body.body, web_url: `${base}/merge_requests/${id}#note_${state.nextNote - 1}` }
          state.notes.push({ ...note, target: 'mr', iid: Number(id) })
          return send(201, note)
        }
        if (sub === 'merge' && req.method === 'PUT') {
          mr.state = 'merged'
          mr.merged_at = new Date().toISOString()
          return send(200, mr)
        }
        return send(200, mr)
      }
      return send(404, { message: '404 Not found' })
    })
  })
  return {
    state,
    listen: (port = 0, host = '127.0.0.1') => new Promise(resolve => server.listen(port, host, () => resolve(server.address().port))),
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
