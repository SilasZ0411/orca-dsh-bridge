import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reports status, runs smoke test, and launches DSH via goose slot', async () => {
  const launched: Array<{ workspaceId: string; agent: string; prompt?: string }> = []
  const host = mockHost({
    storage: {},
    settings: { launcherPath: '', profileOverride: '' },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-demo',
        branch: 'main',
        displayName: 'demo-repo',
        terminals: []
      },
      'agent.launch': (params: unknown) => {
        launched.push(params as { workspaceId: string; agent: string; prompt?: string })
        return { terminalId: 'term-dsh-1' }
      },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })
  const status = await worker.request('dsh.status')
  assert.equal(status.workspaceName, 'demo-repo')
  assert.equal(typeof status.checkedAt, 'number')

  const launch = await worker.request('dsh.launchChat', { prompt: 'hello dsh' })
  assert.deepEqual(launch, { launched: true, terminalId: 'term-dsh-1' })
  assert.deepEqual(launched, [{ workspaceId: 'ws-demo', agent: 'goose', prompt: 'hello dsh' }])

  const smoke = await worker.request('dsh.smokeTest')
  assert.equal(typeof smoke.ok, 'boolean')
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
