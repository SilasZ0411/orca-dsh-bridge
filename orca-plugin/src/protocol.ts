// Shared panel <-> worker contract for Orca DSH Bridge.
export interface DshPluginEntry {
  name: string
  version: string
}

export interface DshProviderSummary {
  id: string
  modelCount: number
  baseHost: string
}

export interface DshModelEntry {
  id: string
  name: string
  efforts: string[]
  defaultEffort?: string
  description?: string
  contextWindow?: number
}

export interface DshProviderCatalogEntry {
  id: string
  label: string
  kind: 'builtin-account' | 'builtin-api' | 'custom'
  baseHost: string
  models: DshModelEntry[]
}

export type DshLaunchSlot = 'grok' | 'kilo' | 'goose'

export interface DshDefaultSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DshBridgePrefs {
  launchSlot: DshLaunchSlot
  visibleProviders: string[] | null
  defaultSelection: DshDefaultSelection | null
}

export interface DshSavePrefsInput {
  launchSlot?: DshLaunchSlot
  visibleProviders?: string[] | null
  defaultSelection?: DshDefaultSelection | null
}

export interface DshLauncherStatus {
  configured: boolean
  exists: boolean
  version: string | null
  displayPath: string
}

export interface DshSmokeTestResult {
  ok: boolean
  checkedAt: number
  version: string | null
  profile: string | null
  message: string
}

export interface DshBridgeStatus {
  dshHomeExists: boolean
  activeProfile: string | null
  agentPreset: string
  defaultModel: string
  permissionPreset: string
  bundles: string[]
  installedPlugins: DshPluginEntry[]
  providers: DshProviderSummary[]
  providerCatalog: DshProviderCatalogEntry[]
  prefs: DshBridgePrefs
  launcher: DshLauncherStatus
  workspaceName: string | null
  lastSmokeTest: DshSmokeTestResult | null
  checkedAt: number
}

export interface DshLaunchResult {
  launched: boolean
  terminalId?: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'dsh.status': { output: DshBridgeStatus }
    'dsh.refresh': { output: DshBridgeStatus }
    'dsh.smokeTest': { output: DshSmokeTestResult }
    'dsh.savePrefs': { input: DshSavePrefsInput; output: DshBridgeStatus }
    'dsh.launchChat': { input?: { prompt?: string }; output: DshLaunchResult }
  }
  interface PluginPanelEvents {
    'dsh.statusChanged': DshBridgeStatus
  }
}
