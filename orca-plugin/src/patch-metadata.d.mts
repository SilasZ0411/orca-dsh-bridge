import type { DshModelEntry, DshProviderCatalogEntry } from './protocol'

export function readPatchMetadata(text: string | null): {
  agentPreset: string
  defaultModel: string
  permissionPreset: string
  providers: Array<Pick<DshProviderCatalogEntry, 'id' | 'label' | 'baseHost'> & { models: DshModelEntry[] }>
}
