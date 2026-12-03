import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  DshBridgeStatus,
  DshLaunchResult,
  DshLauncherStatus,
  DshPluginEntry,
  DshProviderSummary,
  DshSmokeTestResult
} from './protocol'

const execFileAsync = promisify(execFile)
const LAST_SMOKE_KEY = 'lastSmokeTest'
const PROFILE_ORDER = ['desktop', 'dsh-tui', 'web', 'acp'] as const

function resolveDshHomeDir(): string {
  const envHome = process.env.DSH_HOME?.trim()
  return envHome ? resolve(envHome) : join(homedir(), '.dsh')
}

function pickActiveProfile(dshHome: string, override: string): string | null {
  const profilesDir = join(dshHome, 'profiles')
  const explicit = override.trim() || process.env.ORCA_DSH_PROFILE?.trim() || ''
  if (explicit) {
    return existsSync(join(profilesDir, explicit, 'package.json')) ? explicit : explicit
  }
  for (const name of PROFILE_ORDER) {
    if (existsSync(join(profilesDir, name, 'package.json'))) {
      return name
    }
  }
  return null
}

function safeReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function parseProfileManifest(manifestPath: string): {
  bundles: string[]
  installedPlugins: DshPluginEntry[]
} {
  const raw = safeReadText(manifestPath)
  if (!raw) return { bundles: [], installedPlugins: [] }
  try {
    const parsed = JSON.parse(raw) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: unknown } }
    }
    const bundles = Array.isArray(parsed.dsh?.profile?.bundles)
      ? parsed.dsh.profile.bundles.filter((b): b is string => typeof b === 'string')
      : []
    const installedPlugins: DshPluginEntry[] = Object.entries(parsed.dependencies ?? {}).map(
      ([name, version]) => ({
        name,
        version: version.startsWith('link:') ? 'local-link' : String(version)
      })
    )
    return { bundles, installedPlugins }
  } catch {
    return { bundles: [], installedPlugins: [] }
  }
}

function extractPatchMetadata(patchText: string | null): {
  agentPreset: string
  defaultModel: string
  permissionPreset: string
  providers: DshProviderSummary[]
} {
  if (!patchText) {
    return {
      agentPreset: 'standard',
      defaultModel: 'default',
      permissionPreset: 'workspace-write',
      providers: []
    }
  }

  const presetMatch = /selectedDefault:\s*([^\r\n#]+)/.exec(patchText)
  const agentPreset = presetMatch ? presetMatch[1].trim().replace(/^['"]|['"]$/g, '') : 'standard'

  const permMatch = /defaultPreset:\s*([^\r\n#]+)/.exec(patchText)
  const permissionPreset = permMatch ? permMatch[1].trim().replace(/^['"]|['"]$/g, '') : 'workspace-write'

  let defaultModel = 'default'
  const defaultModelSection = /id:\s*agent-default-model[\s\S]*?(?=\n-\s+id:|\s*$)/.exec(patchText)
  if (defaultModelSection) {
    const prov = /provider:\s*([^\r\n#]+)/.exec(defaultModelSection[0])?.[1]?.trim()
    const mod = /model:\s*([^\r\n#]+)/.exec(defaultModelSection[0])?.[1]?.trim()
    if (prov && mod) {
      defaultModel = `${prov.replace(/^['"]|['"]$/g, '')} / ${mod.replace(/^['"]|['"]$/g, '')}`
    }
  }

  const providers: DshProviderSummary[] = []
  const llmSection = /id:\s*llm-pi-ai[\s\S]*?(?=\n-\s+id:|\s*$)/.exec(patchText)
  if (llmSection) {
    const lines = llmSection[0].split(/\r?\n/)
    let inProviders = false
    let current: DshProviderSummary | null = null
    for (const line of lines) {
      if (/^\s{4}providers:\s*$/.test(line)) {
        inProviders = true
        continue
      }
      if (!inProviders) continue
      const provMatch = /^\s{6}([A-Za-z0-9_.-]+):\s*$/.exec(line)
      if (provMatch) {
        if (current) providers.push(current)
        current = { id: provMatch[1], modelCount: 0, baseHost: 'configured' }
        continue
      }
      if (!current) continue
      const urlMatch = /^\s{8}baseURL:\s*([^\r\n#]+)/.exec(line)
      if (urlMatch) {
        try {
          const parsedUrl = new URL(urlMatch[1].trim().replace(/^['"]|['"]$/g, ''))
          current.baseHost = parsedUrl.host
        } catch {
          current.baseHost = 'custom'
        }
      }
      if (/^\s{10}-\s+id:\s*/.test(line)) {
        current.modelCount += 1
      }
    }
    if (current) providers.push(current)
  }

  return { agentPreset, defaultModel, permissionPreset, providers }
}

function resolveDefaultLauncherPath(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const binName = process.platform === 'win32' ? 'orca-dsh-acp.cmd' : 'orca-dsh-acp.mjs'
    const candidate = resolve(here, '..', '..', 'bin', binName)
    return existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}

async function probeLauncherVersion(launcherPath: string): Promise<string | null> {
  if (!existsSync(launcherPath)) return null
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(launcherPath)
    const { stdout } = isWinCmd
      ? await execFileAsync('cmd.exe', ['/d', '/c', launcherPath, '--version'], { timeout: 5000 })
      : await execFileAsync(launcherPath, ['--version'], { timeout: 5000 })
    const trimmed = stdout.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch {
    return null
  }
}

async function inspectLauncher(configuredPath: string): Promise<DshLauncherStatus> {
  const trimmed = configuredPath.trim()
  const detected = trimmed || resolveDefaultLauncherPath() || ''
  if (!detected) {
    return {
      configured: false,
      exists: false,
      version: null,
      displayPath: 'bin/orca-dsh-acp.cmd'
    }
  }
  const exists = existsSync(detected)
  const version = exists ? await probeLauncherVersion(detected) : null
  return {
    configured: Boolean(trimmed || exists),
    exists,
    version,
    displayPath: trimmed ? basename(trimmed) : `bin/${basename(detected)}`
  }
}

async function readStoredSmokeTest(orca: OrcaWorkerApi): Promise<DshSmokeTestResult | null> {
  try {
    const raw = await orca.storage.get(LAST_SMOKE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.ok === 'boolean') {
      return raw as unknown as DshSmokeTestResult
    }
  } catch {
    // Ignore storage read failure on first run
  }
  return null
}

async function collectStatus(orca: OrcaWorkerApi): Promise<DshBridgeStatus> {
  let launcherSetting = ''
  let profileOverride = ''
  try {
    const all = await orca.settings.get()
    if (typeof all.launcherPath === 'string') launcherSetting = all.launcherPath
    if (typeof all.profileOverride === 'string') profileOverride = all.profileOverride
  } catch {
    // Settings capability may be absent in minimal test hosts
  }

  let workspaceName: string | null = null
  if (orca.host.has('workspace.readContext')) {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      workspaceName = ctx?.displayName ?? null
    } catch {
      workspaceName = null
    }
  }

  const dshHome = resolveDshHomeDir()
  const dshHomeExists = existsSync(dshHome)
  const activeProfile = dshHomeExists ? pickActiveProfile(dshHome, profileOverride) : null
  const profileDir = activeProfile ? join(dshHome, 'profiles', activeProfile) : null

  const manifest = profileDir
    ? parseProfileManifest(join(profileDir, 'package.json'))
    : { bundles: [], installedPlugins: [] }
  const patchMeta = extractPatchMetadata(
    profileDir ? safeReadText(join(profileDir, 'cordis.patch.yml')) : null
  )
  const [launcher, lastSmokeTest] = await Promise.all([
    inspectLauncher(launcherSetting),
    readStoredSmokeTest(orca)
  ])

  const status: DshBridgeStatus = {
    dshHomeExists,
    activeProfile,
    agentPreset: patchMeta.agentPreset,
    defaultModel: patchMeta.defaultModel,
    permissionPreset: patchMeta.permissionPreset,
    bundles: manifest.bundles,
    installedPlugins: manifest.installedPlugins,
    providers: patchMeta.providers,
    launcher,
    workspaceName,
    lastSmokeTest,
    checkedAt: Date.now()
  }

  await updateStatusBar(orca, status)
  return status
}

async function updateStatusBar(orca: OrcaWorkerApi, status: DshBridgeStatus): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const ready = Boolean(status.activeProfile && status.launcher.version)
  const label = ready ? `DSH (${status.activeProfile})` : 'DSH (setup)'
  const tooltip = ready
    ? `DSH ACP Bridge ready | profile: ${status.activeProfile} | model: ${status.defaultModel}`
    : 'Configure Goose Custom Command to bin/orca-dsh-acp to enable DSH Native Chat'
  try {
    await orca.host.call('statusBar.update', {
      id: 'dsh-status',
      text: label,
      tone: ready ? 'success' : 'warning',
      tooltip
    })
  } catch {
    // Ignore when running outside desktop window (e.g. headless CLI tests)
  }
}

async function launchDshChat(orca: OrcaWorkerApi, prompt?: string): Promise<DshLaunchResult> {
  if (!orca.host.has('workspace.readContext') || !orca.host.has('agent.launch')) {
    return { launched: false, error: 'Host does not expose workspace/agent launch APIs.' }
  }
  try {
    const ws = await orca.host.call('workspace.readContext')
    if (!ws?.workspaceId) {
      return { launched: false, error: 'Focus a workspace in Orca first, then launch DSH Native Chat.' }
    }
    const cleanPrompt = prompt?.trim()
    const launched = await orca.host.call('agent.launch', {
      workspaceId: ws.workspaceId,
      agent: 'goose',
      ...(cleanPrompt ? { prompt: cleanPrompt } : {})
    })
    return { launched: true, terminalId: launched.terminalId }
  } catch (error) {
    return {
      launched: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('dsh.status', async () => collectStatus(orca))

  orca.panels.handle('dsh.refresh', async () => {
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status
  })

  orca.panels.handle('dsh.smokeTest', async () => {
    const status = await collectStatus(orca)
    const ok = Boolean(status.activeProfile && status.launcher.version)
    const result: DshSmokeTestResult = {
      ok,
      checkedAt: Date.now(),
      version: status.launcher.version,
      profile: status.activeProfile,
      message: ok
        ? `ACP launcher v${status.launcher.version} ready with DSH profile "${status.activeProfile}".`
        : !status.activeProfile
          ? 'No DSH profile found under ~/.dsh/profiles.'
          : 'ACP launcher binary not found or --version probe failed. Set Launcher Path in plugin settings.'
    }
    try {
      await orca.storage.set(LAST_SMOKE_KEY, {
        ok: result.ok,
        checkedAt: result.checkedAt,
        version: result.version,
        profile: result.profile,
        message: result.message
      })
    } catch {
      // Ignore storage write error if storage is unavailable
    }
    orca.panels.post('dsh.statusChanged', { ...status, lastSmokeTest: result })
    return result
  })

  orca.panels.handle('dsh.launchChat', async (input) => {
    return launchDshChat(orca, input?.prompt)
  })

  orca.commands.register('launch-dsh-chat', async () => {
    const res = await launchDshChat(orca)
    return res.launched
      ? `Launched DSH Native Chat (slot: goose, pane: ${res.terminalId ?? 'opened'})`
      : `Failed to launch DSH Native Chat: ${res.error ?? 'unknown error'}`
  })

  orca.commands.register('refresh-status', async () => {
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status.activeProfile
      ? `DSH profile "${status.activeProfile}" (${status.installedPlugins.length} plugins, model: ${status.defaultModel})`
      : 'No DSH profile detected'
  })

  void collectStatus(orca)
}
