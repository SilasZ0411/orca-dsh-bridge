import type { DshModelEntry } from './protocol'

export function readPatchMetadata(text: string | null): {
  agentPreset: string
  defaultModel: string
  permissionPreset: string
  providers: Array<{ id: string; label: string; baseHost: string; models: DshModelEntry[] }>
}
