import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readPatchMetadata } from '../../orca-plugin/src/patch-metadata.mjs';
import { readBridgePrefs, resolveDshHomeDir, resolveVisibleProviderFilter } from './prefs.mjs';

const PROFILE_ORDER = ['desktop', 'dsh-tui', 'web', 'acp'];

export const BUILTIN_DEEPSEEK_MODELS = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    efforts: ['off', 'low', 'high', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    efforts: ['off', 'low', 'high', 'max'],
    defaultEffort: 'high',
    description:
      'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
  },
];

export function pickActiveProfileName(dshHome = resolveDshHomeDir()) {
  const explicit = process.env.ORCA_DSH_PROFILE?.trim();
  if (explicit) return explicit;
  const profilesDir = join(dshHome, 'profiles');
  for (const name of PROFILE_ORDER) {
    if (existsSync(join(profilesDir, name, 'package.json'))) {
      return name;
    }
  }
  return 'acp';
}

function providerLabel(id) {
  switch (id) {
    case 'cpa':
      return 'CPA';
    case 'deepseek-account':
      return 'DeepSeek 内置账号';
    case 'deepseek-official':
      return 'DeepSeek API';
    default:
      return id;
  }
}

export function parsePatchProviders(patchText) {
  return readPatchMetadata(patchText).providers;
}

export function formatModelDisplayName(providerId, providerName, modelName) {
  const badges = { cpa: 'CPA', 'deepseek-account': 'DeepSeek 账号', 'deepseek-official': 'DeepSeek API' };
  const badge = Object.hasOwn(badges, providerId) ? badges[providerId] : providerName?.trim() || providerId;
  return modelName.startsWith(`[${badge}] `) ? modelName : `[${badge}] ${modelName}`;
}

export function providerSortRank(providerId, preferredProviderId) {
  if (preferredProviderId && providerId === preferredProviderId) return 0;
  if (providerId === 'cpa') return 1;
  if (providerId === 'deepseek-account') return 2;
  if (providerId === 'deepseek-official') return 3;
  return 4;
}

export function loadProfileModelCatalog(options = {}) {
  const dshHome = options.dshHome ?? resolveDshHomeDir();
  const profileName = options.profile ?? pickActiveProfileName(dshHome);
  const patchPath = join(dshHome, 'profiles', profileName, 'cordis.patch.yml');

  let patchText = null;
  try {
    patchText = readFileSync(patchPath, 'utf8');
  } catch {
    patchText = null;
  }

  const providers = parsePatchProviders(patchText);
  const seenIds = new Set(providers.map((p) => p.id));
  const cloneBuiltin = () => BUILTIN_DEEPSEEK_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));

  if (!seenIds.has('deepseek-account')) {
    providers.push({
      id: 'deepseek-account',
      label: providerLabel('deepseek-account'),
      baseHost: 'DeepSeek Account',
      models: cloneBuiltin(),
    });
  }
  if (!seenIds.has('deepseek-official')) {
    providers.push({
      id: 'deepseek-official',
      label: providerLabel('deepseek-official'),
      baseHost: 'api.deepseek.com',
      models: cloneBuiltin(),
    });
  }

  const prefs = options.prefs ?? readBridgePrefs();
  const allowedProviders =
    options.allowedProviders !== undefined ? options.allowedProviders : resolveVisibleProviderFilter(prefs);

  const filtered = allowedProviders
    ? providers.filter((provider) => allowedProviders.has(provider.id))
    : providers;

  const preferredProviderId = prefs?.defaultSelection?.provider;
  return filtered
    .map((provider, index) => ({ provider, index }))
    .filter(({ provider }) => provider.models.length > 0)
    .sort(
      (left, right) =>
        providerSortRank(left.provider.id, preferredProviderId) -
          providerSortRank(right.provider.id, preferredProviderId) || left.index - right.index,
    )
    .map(({ provider }) => provider);
}

export function orderEffortsForKilo(efforts, defaultEffort) {
  const unique = [];
  for (const raw of efforts ?? []) {
    const id = String(raw).trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  if (unique.length === 0) return [];

  const preferred =
    defaultEffort && unique.includes(defaultEffort)
      ? defaultEffort
      : unique.includes('high')
        ? 'high'
        : unique.includes('medium')
          ? 'medium'
          : unique[0];

  return [preferred, ...unique.filter((id) => id !== preferred)];
}

export function formatKiloModelsVerbose(catalog) {
  const chunks = [];
  for (const provider of catalog) {
    for (const model of provider.models) {
      const modelKey = `${provider.id}/${model.id}`;
      const ordered = orderEffortsForKilo(model.efforts, model.defaultEffort);
      const metadata = { name: model.name };
      if (ordered.length > 0) {
        metadata.variants = Object.fromEntries(ordered.map((effort) => [effort, {}]));
      }
      chunks.push(`${modelKey}\n${JSON.stringify(metadata, null, 2)}`);
    }
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

export function formatGrokModelsList(catalog, prefs) {
  const selection = prefs?.defaultSelection;
  const defaultId = selection?.provider && selection.model ? `${selection.provider}/${selection.model}` : undefined;
  const lines = ['Available models:'];
  for (const provider of catalog) {
    for (const model of provider.models) {
      const id = `${provider.id}/${model.id}`;
      lines.push(id === defaultId ? `* ${id} (default)` : `- ${id}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function buildGrokModelStateFromCatalog(catalog, currentModelId) {
  const availableModels = catalog.flatMap((provider) => provider.models.map((model) => {
    const efforts = orderEffortsForKilo(model.efforts, model.defaultEffort);
    const [defaultEffort] = efforts;
    const reasoningEfforts = efforts.map((id) => ({
      value: id,
      label: id,
      ...(id === defaultEffort ? { default: true } : {}),
    }));
    return {
      modelId: `${provider.id}/${model.id}`,
      name: formatModelDisplayName(provider.id, provider.label, model.name),
      ...(model.description ? { description: model.description } : {}),
      _meta: {
        supportsReasoningEffort: efforts.length > 0,
        ...(defaultEffort ? { reasoningEffort: defaultEffort, reasoningEfforts } : {}),
        ...(model.contextWindow ? { totalContextTokens: model.contextWindow } : {}),
      },
    };
  }));
  if (availableModels.length === 0) return undefined;
  const current = availableModels.find((model) => model.modelId === currentModelId) ?? availableModels[0];
  return { currentModelId: current.modelId, availableModels };
}
