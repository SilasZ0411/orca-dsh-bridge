import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { findDshInstallDir } from './dsh-install.mjs'
import { readPatchMetadata } from './patch-metadata.mjs'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  DshBridgePrefs,
  DshBridgeStatus,
  DshDefaultSelection,
  DshLaunchResult,
  DshLauncherStatus,
  DshModelEntry,
  DshPluginEntry,
  DshProviderCatalogEntry,
  DshProviderSummary,
  DshSavePrefsInput,
  DshSmokeTestResult
} from './protocol'

const execFileAsync = promisify(execFile)
const LAST_SMOKE_KEY = 'lastSmokeTest'
const PROFILE_ORDER = ['desktop', 'dsh-tui', 'web', 'acp'] as const

const BUILTIN_DEEPSEEK_MODELS: readonly DshModelEntry[] = [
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
    defaultEffort: 'high',
    description:
      'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.'
  }
]

function resolveDshHomeDir(): string {
  const envHome = process.env.DSH_HOME?.trim()
  return envHome ? resolve(envHome) : join(homedir(), '.dsh')
}

function resolveBridgePrefsPath(dshHome: string): string {
  const override = process.env.ORCA_DSH_PREFS_PATH?.trim()
  return override ? resolve(override) : join(dshHome, 'orca-bridge-prefs.json')
}

function pickActiveProfile(dshHome: string, override: string): string | null {
  const profilesDir = join(dshHome, 'profiles')
  const explicit = override.trim() || process.env.ORCA_DSH_PROFILE?.trim() || ''
  if (explicit) {
    return existsSync(join(profilesDir, explicit, 'package.json')) ? explicit : null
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

function normalizeVisibleProviders(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    cleaned.push(trimmed)
  }
  return cleaned.length > 0 ? cleaned : null
}

function normalizeDefaultSelection(raw: unknown): DshDefaultSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, unknown>
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : ''
  const reasoningEffort =
    typeof candidate.reasoningEffort === 'string' ? candidate.reasoningEffort.trim() : ''
  if (!provider || !model) return null
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {})
  }
}

function readBridgePrefs(prefsPath: string): DshBridgePrefs {
  const raw = safeReadText(prefsPath)
  if (!raw) return { version: 1, visibleProviders: null, defaultSelection: null }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      version: 1,
      visibleProviders: normalizeVisibleProviders(parsed.visibleProviders),
      defaultSelection: normalizeDefaultSelection(parsed.defaultSelection)
    }
  } catch {
    return { version: 1, visibleProviders: null, defaultSelection: null }
  }
}

function writeBridgePrefs(prefsPath: string, next: DshBridgePrefs): void {
  mkdirSync(dirname(prefsPath), { recursive: true })
  const payload = {
    version: 1,
    visibleProviders: next.visibleProviders,
    defaultSelection: next.defaultSelection
  }
  writeFileSync(prefsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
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

function cloneBuiltinModels(): DshModelEntry[] {
  return BUILTIN_DEEPSEEK_MODELS.map((entry) => ({
    ...entry,
    efforts: [...entry.efforts]
  }))
}

function buildProviderCatalog(customProviders: Array<{
  id: string
  label: string
  baseHost: string
  models: DshModelEntry[]
}>): DshProviderCatalogEntry[] {
  const catalog: DshProviderCatalogEntry[] = customProviders.map((provider) => ({
    id: provider.id,
    label: provider.label,
    kind:
      provider.id === 'deepseek-account'
        ? 'builtin-account'
        : provider.id === 'deepseek-official'
          ? 'builtin-api'
          : 'custom',
    baseHost: provider.baseHost,
    models: provider.models
  }))

  const presentIds = new Set(catalog.map((p) => p.id))
  if (!presentIds.has('deepseek-account')) {
    catalog.push({
      id: 'deepseek-account',
      label: 'DeepSeek 内置账号',
      kind: 'builtin-account',
      baseHost: 'DeepSeek Account',
      models: cloneBuiltinModels()
    })
  }
  if (!presentIds.has('deepseek-official')) {
    catalog.push({
      id: 'deepseek-official',
      label: 'DeepSeek API',
      kind: 'builtin-api',
      baseHost: 'api.deepseek.com',
      models: cloneBuiltinModels()
    })
  }
  return catalog
}

function extractPatchMetadata(patchText: string | null): {
  agentPreset: string
  defaultModel: string
  permissionPreset: string
  providers: DshProviderSummary[]
  providerCatalog: DshProviderCatalogEntry[]
} {
  const { agentPreset, defaultModel, permissionPreset, providers: parsedProviders } =
    readPatchMetadata(patchText)
  const providers: DshProviderSummary[] = parsedProviders.map((provider) => ({
    id: provider.id,
    modelCount: provider.models.length,
    baseHost: provider.baseHost
  }))

  return {
    agentPreset,
    defaultModel,
    permissionPreset,
    providers,
    providerCatalog: buildProviderCatalog(parsedProviders)
  }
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

function launcherProbeEnv(dshHome: string, activeProfile: string | null): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DSH_HOME: dshHome,
    ORCA_DSH_PREFS_PATH: resolveBridgePrefsPath(dshHome),
    ...(activeProfile ? { ORCA_DSH_PROFILE: activeProfile } : {})
  }
}

async function probeLauncher(
  launcherPath: string, argument: '--version' | 'models', env: NodeJS.ProcessEnv
): Promise<string | null> {
  if (!existsSync(launcherPath)) return null
  const options = { timeout: 5000, windowsHide: true, env }
  try {
    let executable = launcherPath
    let args: string[] = [argument]
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(launcherPath)
    if (isWinCmd) {
      const script = resolve(launcherPath)
      // Quotes protect spaces and metacharacters. Reject expansions performed inside quotes.
      if (/["%\r\n]/.test(script)) return null
      executable = 'cmd.exe'
      args = ['/d', '/v:off', '/s', '/c', `""${script}" ${argument}"`]
    }
    const { stdout } = await execFileAsync(executable, args, {
      ...options,
      windowsVerbatimArguments: isWinCmd
    })
    return stdout.trim()
  } catch {
    return null
  }
}

async function probeLauncherVersion(launcherPath: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const version = await probeLauncher(launcherPath, '--version', env)
  return version && /^\d+\.\d+\.\d+$/.test(version) ? version : null
}

function resolveLauncherPath(configuredPath: string): string | null {
  const trimmed = configuredPath.trim()
  return trimmed || resolveDefaultLauncherPath() || null
}

function touchLauncherFile(configuredPath: string): boolean {
  const target = resolveLauncherPath(configuredPath)
  if (!target || !existsSync(target)) return false
  try {
    const now = new Date()
    utimesSync(target, now, now)
    return true
  } catch {
    return false
  }
}

async function readLauncherSetting(orca: OrcaWorkerApi): Promise<string> {
  try {
    const all = await orca.settings.get()
    return typeof all.launcherPath === 'string' ? all.launcherPath : ''
  } catch {
    return ''
  }
}

async function inspectLauncher(configuredPath: string, env: NodeJS.ProcessEnv): Promise<DshLauncherStatus> {
  const trimmed = configuredPath.trim()
  const detected = resolveLauncherPath(configuredPath)
  if (!detected) {
    return {
      configured: false,
      exists: false,
      version: null,
      displayPath: 'bin/orca-dsh-acp.cmd'
    }
  }
  const exists = existsSync(detected)
  const version = exists ? await probeLauncherVersion(detected, env) : null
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
  const prefs = readBridgePrefs(resolveBridgePrefsPath(dshHome))
  const effectiveDefaultModel = prefs.defaultSelection
    ? `${prefs.defaultSelection.provider} / ${prefs.defaultSelection.model}`
    : patchMeta.defaultModel

  const [launcher, lastSmokeTest] = await Promise.all([
    inspectLauncher(launcherSetting, launcherProbeEnv(dshHome, activeProfile)),
    readStoredSmokeTest(orca)
  ])

  const status: DshBridgeStatus = {
    dshHomeExists,
    activeProfile,
    agentPreset: patchMeta.agentPreset,
    defaultModel: effectiveDefaultModel,
    permissionPreset: patchMeta.permissionPreset,
    bundles: manifest.bundles,
    installedPlugins: manifest.installedPlugins,
    providers: patchMeta.providers,
    providerCatalog: patchMeta.providerCatalog,
    prefs,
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
    ? `DSH ACP Bridge ready in Grok | profile: ${status.activeProfile} | model: ${status.defaultModel}`
    : 'Configure Grok Custom Command to bin/orca-dsh-acp to enable DSH Native Chat'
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
      agent: 'grok',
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
    touchLauncherFile(await readLauncherSetting(orca))
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status
  })

  orca.panels.handle('dsh.savePrefs', async (input: DshSavePrefsInput) => {
    const prefsPath = resolveBridgePrefsPath(resolveDshHomeDir())
    const current = readBridgePrefs(prefsPath)
    const next: DshBridgePrefs = {
      version: 1,
      visibleProviders:
        input && 'visibleProviders' in input
          ? normalizeVisibleProviders(input.visibleProviders)
          : current.visibleProviders,
      defaultSelection:
        input && 'defaultSelection' in input
          ? normalizeDefaultSelection(input.defaultSelection)
          : current.defaultSelection
    }
    writeBridgePrefs(prefsPath, next)
    touchLauncherFile(await readLauncherSetting(orca))
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status
  })

  orca.panels.handle('dsh.smokeTest', async () => {
    const status = await collectStatus(orca)
    const dshInstallDir = findDshInstallDir()
    const dshInstalled = Boolean(dshInstallDir)
    const launcherPath = resolveLauncherPath(await readLauncherSetting(orca))
    const env = launcherProbeEnv(resolveDshHomeDir(), status.activeProfile)
    if (dshInstallDir) env.ORCA_DSH_INSTALL_DIR = dshInstallDir
    const modelsOutput = launcherPath ? await probeLauncher(launcherPath, 'models', env) : null
    const [header, ...rows] = modelsOutput?.split(/\r?\n/) ?? []
    const modelsOk = header === 'Available models:'
    const modelCount = modelsOk ? rows.filter((row) => /^[*-] \S+\/\S+(?: \(default\))?$/.test(row)).length : 0
    const { version } = status.launcher
    const ok = Boolean(status.activeProfile && dshInstalled && version && modelsOk && modelCount > 0)
    let message = `ACP launcher v${version} ready. Grok model discovery returned ${modelCount} models.`
    if (!status.activeProfile) message = 'No active DSH profile found. Check the DSH profile settings.'
    else if (!dshInstalled) message = 'DeepSeek Harness installation not found.'
    else if (!version) message = 'ACP launcher version probe failed. Check Launcher Path in plugin settings.'
    else if (!modelsOk) message = 'ACP launcher models probe failed or returned an invalid model list.'
    else if (modelCount === 0) message = 'ACP launcher returned an empty model list. Check provider visibility.'
    const result: DshSmokeTestResult = {
      ok,
      checkedAt: Date.now(),
      version,
      profile: status.activeProfile,
      dshInstalled,
      modelCount,
      message
    }
    try {
      await orca.storage.set(LAST_SMOKE_KEY, { ...result })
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
      ? `Launched DSH Native Chat in Grok (pane: ${res.terminalId ?? 'opened'})`
      : `Failed to launch DSH Native Chat: ${res.error ?? 'unknown error'}`
  })

  orca.commands.register('refresh-status', async () => {
    touchLauncherFile(await readLauncherSetting(orca))
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status.activeProfile
      ? `DSH profile "${status.activeProfile}" (${status.installedPlugins.length} plugins, model: ${status.defaultModel})`
      : 'No DSH profile detected'
  })

  void collectStatus(orca)
}
