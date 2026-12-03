import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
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
  if (!raw) return { visibleProviders: null, defaultSelection: null }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      visibleProviders: normalizeVisibleProviders(parsed.visibleProviders),
      defaultSelection: normalizeDefaultSelection(parsed.defaultSelection)
    }
  } catch {
    return { visibleProviders: null, defaultSelection: null }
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

function stripYamlScalar(rawValue: string): string {
  const stripped = rawValue.replace(/\s+#.*$/, '').trim()
  return stripped.replace(/^['"]|['"]$/g, '')
}

function providerDisplayLabel(id: string): string {
  switch (id) {
    case 'cpa':
      return 'CPA'
    case 'deepseek-account':
      return 'DeepSeek 内置账号'
    case 'deepseek-official':
      return 'DeepSeek API'
    default:
      return id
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
  baseHost: string
  models: DshModelEntry[]
}>): DshProviderCatalogEntry[] {
  const catalog: DshProviderCatalogEntry[] = customProviders.map((provider) => ({
    id: provider.id,
    label: providerDisplayLabel(provider.id),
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
  if (!patchText) {
    return {
      agentPreset: 'standard',
      defaultModel: 'default',
      permissionPreset: 'workspace-write',
      providers: [],
      providerCatalog: buildProviderCatalog([])
    }
  }

  const presetMatch = /selectedDefault:\s*([^\r\n#]+)/.exec(patchText)
  const agentPreset = presetMatch ? presetMatch[1].trim().replace(/^['"]|['"]$/g, '') : 'standard'

  const permMatch = /defaultPreset:\s*([^\r\n#]+)/.exec(patchText)
  const permissionPreset = permMatch
    ? permMatch[1].trim().replace(/^['"]|['"]$/g, '')
    : 'workspace-write'

  let defaultModel = 'default'
  const defaultModelSection = /id:\s*agent-default-model[\s\S]*?(?=\n-\s+id:|\s*$)/.exec(patchText)
  if (defaultModelSection) {
    const prov = /provider:\s*([^\r\n#]+)/.exec(defaultModelSection[0])?.[1]?.trim()
    const mod = /model:\s*([^\r\n#]+)/.exec(defaultModelSection[0])?.[1]?.trim()
    if (prov && mod) {
      defaultModel = `${prov.replace(/^['"]|['"]$/g, '')} / ${mod.replace(/^['"]|['"]$/g, '')}`
    }
  }

  type MutableProvider = { id: string; baseHost: string; models: DshModelEntry[] }
  const parsedProviders: MutableProvider[] = []
  const llmSection = /id:\s*llm-pi-ai[\s\S]*?(?=\n-\s+id:|\s*$)/.exec(patchText)
  if (llmSection) {
    const lines = llmSection[0].split(/\r?\n/)
    let providersIndent = -1
    let providerIndent = -1
    let modelsIndent = -1
    let modelItemIndent = -1
    let effortsIndent = -1

    let currentProvider: MutableProvider | null = null
    let currentModel: DshModelEntry | null = null

    const flushModel = () => {
      if (currentProvider && currentModel) {
        currentProvider.models.push(currentModel)
      }
      currentModel = null
      effortsIndent = -1
    }

    const flushProvider = () => {
      flushModel()
      if (currentProvider) {
        parsedProviders.push(currentProvider)
      }
      currentProvider = null
      modelsIndent = -1
      modelItemIndent = -1
    }

    for (const rawLine of lines) {
      if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue
      // Skip any credential or secret fields immediately without parsing values.
      if (/^\s*(apiKey|apiKeyEnv|token|secret|password|auth)\b/i.test(rawLine)) continue

      const indent = rawLine.match(/^(\s*)/)?.[1].length ?? 0
      const trimmed = rawLine.trim()

      if (providersIndent < 0) {
        if (/^providers:\s*$/.test(trimmed)) {
          providersIndent = indent
        }
        continue
      }

      if (indent <= providersIndent) {
        flushProvider()
        providersIndent = -1
        continue
      }

      if (providerIndent < 0 || indent === providerIndent) {
        const provMatch = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed)
        if (provMatch) {
          providerIndent = indent
          flushProvider()
          currentProvider = { id: provMatch[1], baseHost: 'configured', models: [] }
          continue
        }
      }

      if (!currentProvider) continue

      if (modelsIndent >= 0 && indent <= modelsIndent) {
        flushModel()
        modelsIndent = -1
        modelItemIndent = -1
      }

      if (effortsIndent >= 0 && indent > effortsIndent && currentModel) {
        const effortMatch = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed)
        if (effortMatch && !currentModel.efforts.includes(effortMatch[1])) {
          currentModel.efforts.push(effortMatch[1])
        }
        continue
      }
      effortsIndent = -1

      if (modelsIndent < 0) {
        const urlMatch = /^baseURL:\s*(.+)$/.exec(trimmed)
        if (urlMatch) {
          try {
            const parsedUrl = new URL(stripYamlScalar(urlMatch[1]))
            currentProvider.baseHost = parsedUrl.host
          } catch {
            currentProvider.baseHost = 'custom'
          }
          continue
        }
        if (/^models:\s*$/.test(trimmed)) {
          modelsIndent = indent
        }
        continue
      }

      const idMatch = /^-\s+id:\s*(.+)$/.exec(trimmed)
      if (idMatch && (modelItemIndent < 0 || indent <= modelItemIndent)) {
        modelItemIndent = indent
        flushModel()
        const id = stripYamlScalar(idMatch[1])
        if (id) {
          currentModel = { id, name: id, efforts: [] }
        }
        continue
      }

      if (!currentModel) continue

      const nameMatch = /^name:\s*(.+)$/.exec(trimmed)
      if (nameMatch) {
        const parsedName = stripYamlScalar(nameMatch[1])
        if (parsedName) currentModel.name = parsedName
        continue
      }

      const descMatch = /^description:\s*(.+)$/.exec(trimmed)
      if (descMatch) {
        const parsedDesc = stripYamlScalar(descMatch[1])
        if (parsedDesc) currentModel.description = parsedDesc
        continue
      }

      const inlineEfforts = /^reasoningEfforts:\s*\{([^}]*)\}\s*$/.exec(trimmed)
      if (inlineEfforts) {
        for (const pair of inlineEfforts[1].split(',')) {
          const key = pair.split(':')[0]?.trim()
          if (key && !currentModel.efforts.includes(key)) {
            currentModel.efforts.push(key)
          }
        }
        continue
      }

      if (/^reasoningEfforts:\s*$/.test(trimmed)) {
        effortsIndent = indent
      }
    }

    flushProvider()
  }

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

async function inspectLauncher(configuredPath: string): Promise<DshLauncherStatus> {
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
  const prefs = readBridgePrefs(resolveBridgePrefsPath(dshHome))
  const effectiveDefaultModel = prefs.defaultSelection
    ? `${prefs.defaultSelection.provider} / ${prefs.defaultSelection.model}`
    : patchMeta.defaultModel

  const [launcher, lastSmokeTest] = await Promise.all([
    inspectLauncher(launcherSetting),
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
    touchLauncherFile(await readLauncherSetting(orca))
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status
  })

  orca.panels.handle('dsh.savePrefs', async (input: DshSavePrefsInput) => {
    const prefsPath = resolveBridgePrefsPath(resolveDshHomeDir())
    const current = readBridgePrefs(prefsPath)
    const next: DshBridgePrefs = {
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
    touchLauncherFile(await readLauncherSetting(orca))
    const status = await collectStatus(orca)
    orca.panels.post('dsh.statusChanged', status)
    return status.activeProfile
      ? `DSH profile "${status.activeProfile}" (${status.installedPlugins.length} plugins, model: ${status.defaultModel})`
      : 'No DSH profile detected'
  })

  void collectStatus(orca)
}
