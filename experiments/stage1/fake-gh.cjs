#!/usr/bin/env node
// Minimal fake `gh` for the stage-1 integration harness.
const fs = require('node:fs')
const stateFile = process.env.SA_FAKE_GH_STATE || '/tmp/sa1-work/gh-state.json'
let state = { issues: [], prs: [], comments: [] }
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch {}
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
const args = process.argv.slice(2)
const out = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0) }
const fail = (m) => { process.stderr.write(m + '\n'); process.exit(1) }
if (args[0] === 'api' && args[1] === 'user') out({ login: 'bot' })
if (args[0] === 'issue' && args[1] === 'list') {
  const searchIdx = args.indexOf('--search')
  const q = searchIdx >= 0 ? args[searchIdx + 1] : ''
  const title = q.replace(/^in:title\s+/, '').toLowerCase()
  out(state.issues.filter(i => !title || i.title.toLowerCase().includes(title)).map(i => ({ number: i.number, title: i.title, url: i.url, state: i.state, body: i.body })))
}
if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues$/.test(args[1]) && args.includes('POST')) {
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
  const issue = { number: state.issues.length + 1, title: get('title'), body: get('body'), state: 'OPEN', url: `https://github.com/o/r/issues/${state.issues.length + 1}` }
  state.issues.push(issue); save(); out({ number: issue.number, html_url: issue.url })
}
if (args[0] === 'issue' && args[1] === 'view') { const n = Number(args[2]); const i = state.issues.find(x => x.number === n); if (!i) fail('no issue'); out(i) }
if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/pulls$/.test(args[1]) && args.includes('POST')) {
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
  const pr = { number: state.prs.length + 1, title: get('title'), body: get('body'), headRefName: get('head'), baseRefName: get('base'), state: 'OPEN', merged: false, url: `https://github.com/o/r/pull/${state.prs.length + 1}`, head: { sha: 'deadbeef' } }
  state.prs.push(pr); save(); out({ number: pr.number, html_url: pr.url, head: { sha: 'deadbeef' } })
}
if (args[0] === 'pr' && args[1] === 'list') {
  const h = args.indexOf('--head'); const branch = h >= 0 ? args[h + 1] : ''
  out(state.prs.filter(p => !branch || p.headRefName === branch).map(p => ({ number: p.number, url: p.url, state: p.state, headRefName: p.headRefName, headRefOid: p.head?.sha })))
}
if (args[0] === 'pr' && args[1] === 'view') { const n = Number(args[2]); const p = state.prs.find(x => x.number === n); if (!p) fail('no pr'); out({ number: p.number, title: p.title, url: p.url, state: p.state, merged: p.merged, headRefName: p.headRefName, headRefOid: p.head?.sha, baseRefName: p.baseRefName, body: p.body, updatedAt: '2026-01-01T00:00:00Z' }) }
if (args[0] === 'api' && /comments$/.test(args[1]) && args.includes('POST')) {
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
  const c = { id: state.comments.length + 1, body: get('body'), url: 'https://github.com/o/r/issues/x#comment' }
  state.comments.push(c); save(); out({ id: c.id, html_url: c.url })
}
fail('fake gh: unhandled ' + args.join(' '))
