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

test('reads legacy prefs, saves provider selection, and always launches Grok', async () => {
  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-plugin-'))

  try {
    const prefsFile = join(tmpDir, 'orca-bridge-prefs.json')
    const dummyLauncher = join(tmpDir, 'orca-dsh-acp.cmd')
    writeFileSync(dummyLauncher, '@echo off\r\nif "%1"=="--version" echo 1.42.0\r\n', 'utf8')
    writeFileSync(prefsFile, JSON.stringify({ version: 1, launchSlot: 'goose', visibleProviders: ['cpa'] }))
    const oldDate = new Date(Date.now() - 60_000)
    utimesSync(dummyLauncher, oldDate, oldDate)
    const initialMtimeMs = statSync(dummyLauncher).mtimeMs
    process.env.ORCA_DSH_PREFS_PATH = prefsFile

    const launched: unknown[] = []
    const host = mockHost({
      storage: {},
      settings: { launcherPath: dummyLauncher },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-demo',
          branch: 'main',
          displayName: 'demo-repo',
          terminals: []
        },
        'agent.launch': (params: unknown) => {
          launched.push(params)
          return { terminalId: 'term-dsh-1' }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const status = await worker.request('dsh.status')
      assert.equal(status.workspaceName, 'demo-repo')
      assert.deepEqual(status.prefs, { version: 1, visibleProviders: ['cpa'], defaultSelection: null })
      assert.equal(typeof status.checkedAt, 'number')
      assert.ok(
        status.providerCatalog.some((p) => p.id === 'deepseek-account') &&
          status.providerCatalog.some((p) => p.id === 'deepseek-official')
      )
      const launch = await worker.request('dsh.launchChat', { prompt: 'hello grok' })
      assert.deepEqual(launch, { launched: true, terminalId: 'term-dsh-1' })
      assert.deepEqual(launched, [{ workspaceId: 'ws-demo', agent: 'grok', prompt: 'hello grok' }])

      const defaultSelection = {
        provider: 'deepseek-account',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'max'
      }
      const saved = await worker.request('dsh.savePrefs', { visibleProviders: ['cpa'], defaultSelection })
      assert.deepEqual(saved.prefs, { version: 1, visibleProviders: ['cpa'], defaultSelection })
      assert.equal(saved.defaultModel, 'deepseek-account / deepseek-v4-pro')
      assert.deepEqual(JSON.parse(readFileSync(prefsFile, 'utf8')), saved.prefs)
      assert.ok(
        statSync(dummyLauncher).mtimeMs > initialMtimeMs,
        'dsh.savePrefs must touch the launcher file mtime so Orca invalidates its stale catalog cache'
      )

      const reset = await worker.request('dsh.savePrefs', { visibleProviders: null, defaultSelection: null })
      assert.deepEqual(reset.prefs, { version: 1, visibleProviders: null, defaultSelection: null })
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (prevPrefsPath === undefined) delete process.env.ORCA_DSH_PREFS_PATH
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefsPath
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('smoke test checks the active profile, DSH installation, launcher version and model discovery', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca dsh smoke '))
  const keys = ['DSH_HOME', 'ORCA_DSH_PREFS_PATH', 'ORCA_DSH_INSTALL_DIR', 'ORCA_DSH_TEST_MODELS_INVALID']
  const previous = keys.map((key) => process.env[key])
  try {
    const profileDir = join(tmpDir, 'profiles', 'acp')
    const installDir = join(tmpDir, 'dsh-install')
    const prefsPath = join(tmpDir, 'prefs.json')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(join(installDir, 'lib'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}')
    writeFileSync(join(installDir, 'package.json'), '{}')
    writeFileSync(join(installDir, 'lib', 'profile-boot.js'), '')
    writeFileSync(prefsPath, '{}')
    process.env.DSH_HOME = tmpDir
    process.env.ORCA_DSH_PREFS_PATH = prefsPath
    process.env.ORCA_DSH_INSTALL_DIR = installDir
    delete process.env.ORCA_DSH_TEST_MODELS_INVALID

    const windows = process.platform === 'win32'
    const mockLauncher = join(tmpDir, windows ? 'mock launcher.cmd' : 'mock launcher')
    const script = windows ? [
      '@echo off',
      'if not "%ORCA_DSH_PROFILE%"=="acp" exit /b 1',
      'if not exist "%DSH_HOME%\\profiles\\acp\\package.json" exit /b 1',
      'if not exist "%ORCA_DSH_PREFS_PATH%" exit /b 1',
      'if "%1"=="--version" (echo 1.42.0& exit /b 0)',
      'if not "%1"=="models" exit /b 1',
      'if defined ORCA_DSH_TEST_MODELS_INVALID (echo SYNTHETIC_PRIVATE_MARKER& exit /b 0)',
      'echo Available models:',
      'echo * cpa/first (default)',
      'echo - cpa/second',
      ''
    ].join('\r\n') : [
      '#!/bin/sh',
      '[ "$ORCA_DSH_PROFILE" = acp ] && [ -f "$DSH_HOME/profiles/acp/package.json" ] && [ -f "$ORCA_DSH_PREFS_PATH" ] || exit 1',
      'if [ "$1" = --version ]; then echo 1.42.0; exit 0; fi',
      '[ "$1" = models ] || exit 1',
      'if [ -n "$ORCA_DSH_TEST_MODELS_INVALID" ]; then echo SYNTHETIC_PRIVATE_MARKER; exit 0; fi',
      "printf '%s\\n' 'Available models:' '* cpa/first (default)' '- cpa/second'",
      ''
    ].join('\n')
    writeFileSync(mockLauncher, script, { encoding: 'utf8', mode: 0o755 })
    const host = mockHost({ storage: {}, settings: { profileOverride: 'acp', launcherPath: mockLauncher } })
    const worker = await mountWorker(main, { host })
    try {
      const pass = await worker.request('dsh.smokeTest')
      assert.equal(pass.ok, true)
      assert.equal(pass.profile, 'acp')
      assert.equal(pass.version, '1.42.0')
      assert.equal(pass.dshInstalled, true)
      assert.equal(pass.modelCount, 2)
      assert.deepEqual((await worker.request('dsh.status')).lastSmokeTest, pass)

      process.env.ORCA_DSH_TEST_MODELS_INVALID = '1'
      const fail = await worker.request('dsh.smokeTest')
      assert.equal(fail.ok, false)
      assert.equal(fail.dshInstalled, true)
      assert.equal(fail.version, '1.42.0')
      assert.equal(fail.modelCount, 0)
      assert.equal(fail.message, 'ACP launcher models probe failed or returned an invalid model list.')
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
