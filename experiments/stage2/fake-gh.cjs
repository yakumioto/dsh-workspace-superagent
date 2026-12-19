#!/usr/bin/env node
// Fake `gh` for the stage-2 integration harness. State lives in a JSON file:
// issues, prs, comments. Supports a "receipt lost" mode where a PR creation
// succeeds on the platform but the CLI exits non-zero.
const fs = require('node:fs')
const stateFile = process.env.SA_FAKE_GH_STATE || '/tmp/sa2-work/gh-state.json'
let state = { issues: [], prs: [], comments: [], nextPr: 1, nextIssue: 1, nextComment: 1 }
try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) } } catch {}
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 1))
const args = process.argv.slice(2)
const out = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0) }
const fail = (m) => { process.stderr.write(m + '\n'); process.exit(1) }
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : '' }
const field = (name) => {
  // gh api -f key=value
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-f' && String(args[i + 1]).startsWith(`${name}=`)) return args[i + 1].slice(name.length + 1)
  }
  return ''
}

if (args[0] === 'api' && args[1] === 'user') out({ login: 'sa-bot' })

if (args[0] === 'issue' && args[1] === 'list') {
  const q = opt('--search').replace(/^in:title\s+/i, '').toLowerCase()
  out(state.issues.filter(i => !q || i.title.toLowerCase().includes(q)).map(i => ({ number: i.number, title: i.title, url: i.url, state: i.state, body: i.body })))
}
if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues$/.test(args[1]) && args.includes('POST')) {
  const number = state.nextIssue++
  const issue = { number, title: field('title'), body: field('body'), state: 'OPEN', url: `https://github.com/o/r/issues/${number}` }
  state.issues.push(issue); save(); out({ number: issue.number, html_url: issue.url })
}
if (args[0] === 'issue' && args[1] === 'view') {
  const i = state.issues.find(x => x.number === Number(args[2]))
  if (!i) fail('no issue'); out(i)
}
if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/pulls$/.test(args[1]) && args.includes('POST')) {
  const head = field('head')
  const existing = state.prs.find(p => p.headRefName === head)
  const pr = existing ?? {
    number: state.nextPr++, title: field('title'), body: field('body'),
    headRefName: head, baseRefName: field('base'), state: 'OPEN', merged: false,
    url: `https://github.com/o/r/pull/${state.nextPr - 1}`,
    head: { sha: state.headShaByBranch?.[head] ?? 'deadbeef' },
  }
  if (!existing) { state.prs.push(pr); save() }
  if (String(process.env.SA_FAKE_GH_LOSE_RECEIPT_FOR ?? '').split(',').includes(head)) {
    fail('simulated receipt loss: PR created, response lost')
  }
  out({ number: pr.number, html_url: pr.url, head: { sha: pr.head?.sha } })
}
if (args[0] === 'pr' && args[1] === 'list') {
  const branch = opt('--head')
  out(state.prs.filter(p => !branch || p.headRefName === branch).map(p => ({ number: p.number, url: p.url, state: p.state, headRefName: p.headRefName, headRefOid: p.head?.sha })))
}
if (args[0] === 'pr' && args[1] === 'view') {
  const p = state.prs.find(x => x.number === Number(args[2]))
  if (!p) fail('no pr')
  out({ number: p.number, title: p.title, url: p.url, state: p.state, merged: p.merged, headRefName: p.headRefName, headRefOid: p.head?.sha, baseRefName: p.baseRefName, body: p.body, updatedAt: '2026-01-01T00:00:00Z' })
}
if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(args[1]) && args.includes('POST')) {
  const comment = { id: state.nextComment++, body: field('body'), url: `https://github.com/o/r/issues/x#issuecomment-${state.nextComment - 1}` }
  state.comments.push(comment); save(); out({ id: comment.id, html_url: comment.url })
}
fail('fake gh: unhandled ' + args.join(' '))
