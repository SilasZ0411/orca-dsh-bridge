import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { DshBridgeStatus } from './protocol'

const sampleStatus: DshBridgeStatus = {
  dshHomeExists: true,
  activeProfile: 'desktop',
  agentPreset: 'ptc',
  defaultModel: 'cpa / hy4-flash-free',
  permissionPreset: 'danger-full-access',
  bundles: ['@deepseek-ai/dsh-base', 'dsh-auto-memory'],
  installedPlugins: [{ name: 'dsh-auto-memory', version: '1.12.0' }],
  providers: [{ id: 'cpa', modelCount: 35, baseHost: '127.0.0.1:8317' }],
  launcher: {
    configured: true,
    exists: true,
    version: '1.42.0',
    displayPath: 'bin/orca-dsh-acp.cmd'
  },
  workspaceName: 'my-workspace',
  lastSmokeTest: null,
  checkedAt: 1700000000000
}

test('renders DSH profile, plugins, and triggers launch + smoke test', async () => {
  let launches = 0
  const host = mockHost({
    requests: {
      'dsh.status': () => sampleStatus,
      'dsh.refresh': () => sampleStatus,
      'dsh.smokeTest': () => ({
        ok: true,
        checkedAt: 1700000001000,
        version: '1.42.0',
        profile: 'desktop',
        message: 'ACP launcher v1.42.0 ready.'
      }),
      'dsh.launchChat': () => {
        launches += 1
        return { launched: true, terminalId: 'term-1' }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ role: 'status' })?.text, 'Ready')

  await view.press({ text: 'Launch DSH Chat' })
  assert.equal(launches, 1)

  await view.press({ text: 'Smoke Test' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
