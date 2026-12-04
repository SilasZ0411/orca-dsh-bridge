import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { DshBridgeStatus, DshSavePrefsInput } from './protocol'

const sampleStatus: DshBridgeStatus = {
  dshHomeExists: true,
  activeProfile: 'desktop',
  agentPreset: 'ptc',
  defaultModel: 'cpa / kimi-k3',
  permissionPreset: 'danger-full-access',
  bundles: ['@deepseek-ai/dsh-base', 'dsh-auto-memory'],
  installedPlugins: [{ name: 'dsh-auto-memory', version: '1.12.0' }],
  providers: [{ id: 'cpa', modelCount: 2, baseHost: '127.0.0.1:8317' }],
  providerCatalog: [
    {
      id: 'cpa',
      label: 'CPA',
      kind: 'custom',
      baseHost: '127.0.0.1:8317',
      models: [
        { id: 'kimi-k3', name: 'kimi-k3', efforts: ['low', 'high', 'max'] },
        { id: 'hy4-flash-free', name: 'hy4-flash-free', efforts: ['high'] }
      ]
    },
    {
      id: 'deepseek-account',
      label: 'DeepSeek 内置账号',
      kind: 'builtin-account',
      baseHost: 'DeepSeek Account',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          efforts: ['off', 'low', 'high', 'max'],
          defaultEffort: 'high'
        },
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek-V4-Pro',
          efforts: ['off', 'low', 'high', 'max'],
          defaultEffort: 'high'
        }
      ]
    }
  ],
  prefs: {
    launchSlot: 'grok',
    visibleProviders: null,
    defaultSelection: null
  },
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

test('renders slot + 2-level provider selector, saves prefs, and triggers launch + smoke test', async () => {
  let launches = 0
  const savedCalls: DshSavePrefsInput[] = []
  let currentStatus: DshBridgeStatus = structuredClone(sampleStatus)

  const host = mockHost({
    requests: {
      'dsh.status': () => currentStatus,
      'dsh.refresh': () => currentStatus,
      'dsh.savePrefs': (input: DshSavePrefsInput) => {
        savedCalls.push(input)
        currentStatus = {
          ...currentStatus,
          prefs: {
            launchSlot:
              'launchSlot' in input && input.launchSlot
                ? input.launchSlot
                : currentStatus.prefs.launchSlot,
            visibleProviders:
              'visibleProviders' in input
                ? (input.visibleProviders ?? null)
                : currentStatus.prefs.visibleProviders,
            defaultSelection:
              'defaultSelection' in input
                ? (input.defaultSelection ?? null)
                : currentStatus.prefs.defaultSelection
          }
        }
        return currentStatus
      },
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
  const slotSelect = { label: '原生对话槽位 (Orca Slot)' }
  assert.equal(view.valueOf(slotSelect), 'grok')
  assert.deepEqual(view.find(slotSelect)?.props.options, [
    { value: 'grok', label: 'Grok（推荐：单槽位全能，原生下拉框可选全模型推理强度且支持编排指定 --model/--effort）' },
    { value: 'kilo', label: 'Kilocode（兼容模式）' },
    { value: 'goose', label: 'Goose（兼容模式）' }
  ])
  assert.ok(view.find({ text: 'Open Orca Settings → Agents → Grok → Custom Command and point it to:' }))
  assert.equal(view.valueOf({ label: '供应商 (Provider)' }), 'cpa')
  assert.equal(view.valueOf({ label: '模型 (Model)' }), 'kimi-k3')

  for (const launchSlot of ['kilo', 'goose', 'grok']) {
    await view.select(slotSelect, launchSlot)
    assert.deepEqual(savedCalls.at(-1), { launchSlot })
    assert.equal(view.valueOf(slotSelect), launchSlot)
  }

  await view.select({ label: '供应商 (Provider)' }, 'deepseek-account')
  assert.equal(view.valueOf({ label: '供应商 (Provider)' }), 'deepseek-account')
  assert.equal(view.valueOf({ label: '模型 (Model)' }), 'deepseek-flash')
  assert.equal(view.valueOf({ label: '推理强度 (Reasoning Effort)' }), 'high')

  await view.select({ label: '模型 (Model)' }, 'deepseek-v4-pro')
  await view.select({ label: '推理强度 (Reasoning Effort)' }, 'max')
  await view.press({ text: '设为默认模型' })
  assert.deepEqual(savedCalls.at(-1), {
    defaultSelection: {
      provider: 'deepseek-account',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max'
    }
  })

  await view.press({ text: '仅原生显示此供应商' })
  assert.deepEqual(savedCalls.at(-1), { visibleProviders: ['deepseek-account'] })

  await view.press({ text: 'Launch DSH Chat' })
  assert.equal(launches, 1)

  await view.press({ text: 'Smoke Test' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
