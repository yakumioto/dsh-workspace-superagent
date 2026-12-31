import test from 'node:test'
import assert from 'node:assert/strict'
import { registeredWorkspaces, workspaceDirectory } from '../../src/host/util/workspace-path.ts'

test('a DSH 0.4 workspace directory is read from its default environment', () => {
  const workspace = { id: 'w1', title: 'dsh-workspace-superagent', defaultEnvironmentId: 'env-1' }
  const registry = {
    list: () => [workspace],
    get: id => (id === 'w1' ? workspace : undefined),
    environments: {
      mainDirectory: id => {
        if (id !== 'env-1') throw new Error('unknown environment')
        return '/home/mioto/workspace/me/dsh-workspace-superagent'
      },
    },
  }
  assert.equal(workspaceDirectory(registry, workspace), '/home/mioto/workspace/me/dsh-workspace-superagent')
  assert.deepEqual(registeredWorkspaces(registry), [{
    id: 'w1', path: '/home/mioto/workspace/me/dsh-workspace-superagent', title: 'dsh-workspace-superagent',
  }])
})

test('a host that exposes workspace.path keeps using it', () => {
  const workspace = { id: 'w1', title: 'w1', path: '/tmp/w1' }
  const registry = { list: () => [workspace] }
  assert.equal(workspaceDirectory(registry, workspace), '/tmp/w1')
  assert.deepEqual(registeredWorkspaces(registry), [{ id: 'w1', path: '/tmp/w1', title: 'w1' }])
})

test('a workspace without a readable directory or an unknown environment is left out', () => {
  const broken = { id: 'w2', title: 'w2', defaultEnvironmentId: 'missing' }
  const registry = {
    list: () => [{ id: 'w1', title: 'w1', path: '/tmp/w1' }, broken, { title: 'no id' }],
    environments: { mainDirectory: () => { throw new Error('unknown environment') } },
  }
  assert.equal(workspaceDirectory(registry, broken), undefined)
  assert.deepEqual(registeredWorkspaces(registry), [{ id: 'w1', path: '/tmp/w1', title: 'w1' }])
})

test('an old host entity with prototype getters keeps its directory', () => {
  class Entity {
    constructor() { this.id = 'w1' }
    get path() { return '/tmp/w1' }
    get title() { return 'w1' }
  }
  assert.deepEqual(registeredWorkspaces({ list: () => [new Entity()] }), [{ id: 'w1', path: '/tmp/w1', title: 'w1' }])
})
