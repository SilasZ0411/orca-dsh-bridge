import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reports status, manages bridge prefs, runs smoke test, and launches DSH via goose slot', async () => {
  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-plugin-'))
  const prefsFile = join(tmpDir, 'orca-bridge-prefs.json')
  const dummyLauncher = join(tmpDir, 'orca-dsh-acp.cmd')
  writeFileSync(dummyLauncher, '@echo off\r\nif "%1"=="--version" echo 1.42.0\r\n', 'utf8')
  const oldDate = new Date(Date.now() - 60_000)
  utimesSync(dummyLauncher, oldDate, oldDate)
  const initialMtimeMs = statSync(dummyLauncher).mtimeMs
  process.env.ORCA_DSH_PREFS_PATH = prefsFile

  try {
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
    assert.equal(typeof status.checkedAt, 'number')
    assert.ok(
      status.providerCatalog.some((p) => p.id === 'deepseek-account') &&
        status.providerCatalog.some((p) => p.id === 'deepseek-official')
    )

    const saved = await worker.request('dsh.savePrefs', {
      visibleProviders: ['cpa'],
      defaultSelection: {
        provider: 'deepseek-account',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'max'
      }
    })
    assert.deepEqual(saved.prefs.visibleProviders, ['cpa'])
    assert.deepEqual(saved.prefs.defaultSelection, {
      provider: 'deepseek-account',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max'
    })
    assert.equal(saved.defaultModel, 'deepseek-account / deepseek-v4-pro')
    const persisted = JSON.parse(readFileSync(prefsFile, 'utf8'))
    assert.deepEqual(persisted.visibleProviders, ['cpa'])
    assert.ok(
      statSync(dummyLauncher).mtimeMs > initialMtimeMs,
      'dsh.savePrefs must touch the launcher file mtime so Orca invalidates its stale catalog cache'
    )

    const reset = await worker.request('dsh.savePrefs', {
      visibleProviders: null,
      defaultSelection: null
    })
    assert.equal(reset.prefs.visibleProviders, null)
    assert.equal(reset.prefs.defaultSelection, null)

    const launch = await worker.request('dsh.launchChat', { prompt: 'hello dsh' })
    assert.deepEqual(launch, { launched: true, terminalId: 'term-dsh-1' })
    assert.deepEqual(launched, [{ workspaceId: 'ws-demo', agent: 'goose', prompt: 'hello dsh' }])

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
