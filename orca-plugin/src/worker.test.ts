import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { DshBridgeStatus } from './protocol'

test('reads catalog and preset fields only from their top-level patch entries', async () => {
  const prevHome = process.env.DSH_HOME
  const prevPrefs = process.env.ORCA_DSH_PREFS_PATH
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-patch-'))
  try {
    process.env.DSH_HOME = tmpDir
    process.env.ORCA_DSH_PREFS_PATH = join(tmpDir, 'prefs.json')
    const profileDir = join(tmpDir, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}', 'utf8')
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      '---',
      '- id: earlier',
      '  name: "id: llm-pi-ai"',
      '  config:',
      '    selectedDefault: SYNTHETIC_WRONG_PRESET',
      '    defaultPreset: SYNTHETIC_WRONG_PERMISSION',
      '    providers: {decoy: {models: [{id: fake, name: SYNTHETIC_DECOY}]}}',
      '    note: |-',
      '      id: llm-pi-ai',
      '      providers:',
      '        decoy:',
      '          models:',
      '            - id: fake',
      '              name: SYNTHETIC_BLOCK_MARKER',
      '---',
      'agent-preset-registry: {config: {selectedDefault: custom-agent}}',
      'permission: {config: {defaultPreset: read-only}}',
      'agent-default-model: {config: {provider: cpa, model: demo}}',
      'llm-pi-ai:',
      '  config:',
      '    providers:',
      '      cpa:',
      '        "reasoning": "low"',
      '        baseURL: https://example.invalid/path',
      '        "headers": {name: SYNTHETIC_HEADER_MARKER}',
      '        models:',
      '        - id: demo',
      '          name: "Demo #1" # comment',
      '          description: >-',
      '            Folded',
      '            description',
      '          reasoningEfforts: {"high": high, low: low}',
      '          auth: {name: SYNTHETIC_AUTH_MARKER}',
      '        - {id: next, reasoningEfforts: {low: low, high: high}, defaultEffort: high}',
      '      other:',
      "        'reasoning': 'minimal'",
      '        models: [{id: sample, reasoningEfforts: {high: high, minimal: minimal}}]',
      ''
    ].join('\n'), 'utf8')

    const worker = await mountWorker(main, { host: mockHost({ settings: { profileOverride: 'desktop' } }) })
    try {
      const status: DshBridgeStatus = await worker.request('dsh.status')
      assert.equal(status.agentPreset, 'custom-agent')
      assert.equal(status.permissionPreset, 'read-only')
      assert.equal(status.defaultModel, 'cpa / demo')
      assert.ok(!JSON.stringify(status).includes('SYNTHETIC_'))
      assert.ok(!status.providerCatalog.some((provider) => provider.id === 'decoy'))
      const cpa = status.providerCatalog.find((provider) => provider.id === 'cpa')
      assert.equal(cpa?.baseHost, 'example.invalid')
      assert.deepEqual(cpa?.models, [
        { id: 'demo', name: 'Demo #1', description: 'Folded description', efforts: ['high', 'low'], defaultEffort: 'low' },
        { id: 'next', name: 'next', efforts: ['low', 'high'], defaultEffort: 'high' }
      ])
      assert.equal(status.providerCatalog.find((provider) => provider.id === 'other')?.models[0]?.defaultEffort, 'minimal')
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPrefs === undefined) delete process.env.ORCA_DSH_PREFS_PATH
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefs
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('reports status, manages bridge prefs, runs smoke test, and launches DSH via configured slot', async () => {
  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-plugin-'))

  try {
    const prefsFile = join(tmpDir, 'orca-bridge-prefs.json')
    const dummyLauncher = join(tmpDir, 'orca-dsh-acp.cmd')
    writeFileSync(dummyLauncher, '@echo off\r\nif "%1"=="--version" echo 1.42.0\r\n', 'utf8')
    const oldDate = new Date(Date.now() - 60_000)
    utimesSync(dummyLauncher, oldDate, oldDate)
    const initialMtimeMs = statSync(dummyLauncher).mtimeMs
    process.env.ORCA_DSH_PREFS_PATH = prefsFile

    const launched: Array<{ workspaceId: string; agent: string; prompt?: string }> = []
    const host = mockHost({
      storage: {},
      settings: { launcherPath: dummyLauncher, profileOverride: '' },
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
    assert.equal(status.prefs.launchSlot, 'grok')
    assert.equal(typeof status.checkedAt, 'number')
    assert.ok(
      status.providerCatalog.some((p) => p.id === 'deepseek-account') &&
        status.providerCatalog.some((p) => p.id === 'deepseek-official')
    )
    const launchGrok = await worker.request('dsh.launchChat', { prompt: 'hello grok' })
    assert.deepEqual(launchGrok, { launched: true, terminalId: 'term-dsh-1' })

    const saved = await worker.request('dsh.savePrefs', {
      launchSlot: 'kilo',
      visibleProviders: ['cpa'],
      defaultSelection: {
        provider: 'deepseek-account',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'max'
      }
    })
    assert.equal(saved.prefs.launchSlot, 'kilo')
    assert.deepEqual(saved.prefs.visibleProviders, ['cpa'])
    assert.deepEqual(saved.prefs.defaultSelection, {
      provider: 'deepseek-account',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max'
    })
    assert.equal(saved.defaultModel, 'deepseek-account / deepseek-v4-pro')
    const persisted = JSON.parse(readFileSync(prefsFile, 'utf8'))
    assert.equal(persisted.launchSlot, 'kilo')
    assert.deepEqual(persisted.visibleProviders, ['cpa'])
    assert.ok(
      statSync(dummyLauncher).mtimeMs > initialMtimeMs,
      'dsh.savePrefs must touch the launcher file mtime so Orca invalidates its stale catalog cache'
    )

    const launchKilo = await worker.request('dsh.launchChat', { prompt: 'hello kilo' })
    assert.deepEqual(launchKilo, { launched: true, terminalId: 'term-dsh-1' })

    const reset = await worker.request('dsh.savePrefs', {
      launchSlot: 'goose',
      visibleProviders: null,
      defaultSelection: null
    })
    assert.equal(reset.prefs.launchSlot, 'goose')
    assert.equal(reset.prefs.visibleProviders, null)
    assert.equal(reset.prefs.defaultSelection, null)

    const launchGoose = await worker.request('dsh.launchChat', { prompt: 'hello dsh' })
    assert.deepEqual(launchGoose, { launched: true, terminalId: 'term-dsh-1' })
    assert.deepEqual(launched, [
      { workspaceId: 'ws-demo', agent: 'grok', prompt: 'hello grok' },
      { workspaceId: 'ws-demo', agent: 'kilo', prompt: 'hello kilo' },
      { workspaceId: 'ws-demo', agent: 'goose', prompt: 'hello dsh' }
    ])

    const smoke = await worker.request('dsh.smokeTest')
    assert.equal(typeof smoke.ok, 'boolean')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    if (prevPrefsPath === undefined) delete process.env.ORCA_DSH_PREFS_PATH
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefsPath
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
