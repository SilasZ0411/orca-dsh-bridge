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
    'dsh.launchChat': { input?: { prompt?: string }; output: DshLaunchResult }
  }
  interface PluginPanelEvents {
    'dsh.statusChanged': DshBridgeStatus
  }
}
