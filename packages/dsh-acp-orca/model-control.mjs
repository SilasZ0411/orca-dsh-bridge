import { formatModelDisplayName, providerSortRank } from './catalog.mjs';
import { readBridgePrefs, resolveVisibleProviderFilter } from './prefs.mjs';

const MODEL_CONFIG_ID = 'model';
const REASONING_CONFIG_ID = 'reasoning_effort';
const MODE_CONFIG_ID = 'mode';

const ACP_MODES = [
  { value: 'approve', name: 'Ask / Read-Only', description: 'Prompt before running modifying tools' },
  { value: 'smart_approve', name: 'Workspace Write', description: 'Allow workspace edits; ask when needed' },
  { value: 'auto', name: 'Full Access', description: 'Run tools without approval prompts' },
];

const ACP_TO_DSH_PRESETS = {
  approve: ['read-only', 'workspace-write'],
  smart_approve: ['workspace-write', 'read-only'],
  auto: ['danger-full-access', 'workspace-write'],
};

function dshPresetToAcpMode(presetName) {
  switch (presetName) {
    case 'read-only':
      return 'approve';
    case 'workspace-write':
      return 'smart_approve';
    case 'danger-full-access':
    case 'auto':
      return 'auto';
    default:
      return 'smart_approve';
  }
}

export function shouldAutoApproveAcpPermission(mode) {
  return mode === 'auto';
}

export class AcpModelConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AcpModelConfigError';
  }
}

function parseModelSelection(value) {
  const slash = value.indexOf('/');
  if (slash > 0 && slash < value.length - 1) {
    const provider = value.slice(0, slash).trim();
    const model = value.slice(slash + 1).trim();
    if (provider && model) return { provider, model };
  }
  return undefined;
}

function grokReasoningMetadata(reasoning) {
  const efforts = (reasoning?.efforts ?? [])
    .map((effort) => ({ ...effort, id: String(effort.id).trim() }))
    .filter((effort) => effort.id);
  if (efforts.length === 0) return { supportsReasoningEffort: false };

  const ids = new Set(efforts.map((effort) => effort.id));
  const defaultEffort = [reasoning.defaultEffort, 'high', 'medium']
    .find((id) => ids.has(id)) ?? efforts[0].id;
  return {
    supportsReasoningEffort: true,
    reasoningEffort: defaultEffort,
    reasoningEfforts: efforts.map((effort) => ({
      value: effort.id,
      label: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
      ...(effort.id === defaultEffort ? { default: true } : {}),
    })),
  };
}

export async function buildGrokModelState(ctx, currentSelection, signal) {
  const currentProvider = currentSelection?.provider;
  const currentModel = currentSelection?.model;
  const currentModelId = currentProvider && currentModel ? `${currentProvider}/${currentModel}` : undefined;
  const allowedProviders = resolveVisibleProviderFilter(readBridgePrefs());
  let providers;
  try {
    providers = ctx.llm.listProviders() ?? [];
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }

  providers = providers.filter(({ id }) => id === currentProvider || !allowedProviders || allowedProviders.has(id));
  if (currentModelId && !providers.some(({ id }) => id === currentProvider)) {
    providers.push({ id: currentProvider, name: currentProvider });
  }
  providers.sort((left, right) => providerSortRank(left.id, currentProvider) - providerSortRank(right.id, currentProvider));

  const groups = await Promise.all(providers.map(async (provider) => {
    const providerId = provider.id;
    const isCurrentProvider = providerId === currentProvider;
    let models = [];
    try {
      models = (await ctx.llm.listModels(providerId)) ?? [];
    } catch {
      signal?.throwIfAborted();
    }
    if (allowedProviders && !allowedProviders.has(providerId)) {
      models = models.filter((model) => isCurrentProvider && model.id === currentModel);
    }
    const entries = [...models];
    if (isCurrentProvider && currentModelId && !models.some((model) => model.id === currentModel)) {
      entries.push({ id: currentModel, name: currentModel });
    }
    return Promise.all(entries.map(async (model) => {
      let info;
      try {
        info = await ctx.llm.resolveModelInfo(providerId, model.id, signal);
      } catch {
        signal?.throwIfAborted();
      }
      const totalContextTokens = info?.context?.contextWindow;
      return {
        modelId: `${providerId}/${model.id}`,
        name: formatModelDisplayName(providerId, provider.name, model.name),
        ...(model.description === undefined ? {} : { description: model.description }),
        _meta: {
          ...grokReasoningMetadata(info?.reasoning),
          ...(Number.isInteger(totalContextTokens) && totalContextTokens > 0 ? { totalContextTokens } : {}),
        },
      };
    }));
  }));

  const availableModels = groups.flat();
  if (availableModels.length === 0) return undefined;
  const current = availableModels.find((model) => model.modelId === currentModelId) ?? availableModels[0];
  return { currentModelId: current.modelId, availableModels };
}

export class OrcaAcpModelControl {
  #tail = Promise.resolve();
  #hasResolvedState = false;
  #acpMode;

  constructor(ctx, session, model, ReasoningEffortId) {
    this.ctx = ctx;
    this.session = session;
    this.model = model;
    this.ReasoningEffortId = ReasoningEffortId;

    const presets = ctx.get('permissionPresets');
    let rawPreset;
    try {
      rawPreset = presets?.current(session);
    } catch {
      // Fall back to the workspace-write mode if there is no current preset.
    }
    this.#acpMode = dshPresetToAcpMode(rawPreset);
    const alwaysApprove = process.env.ORCA_DSH_ALWAYS_APPROVE;
    if (alwaysApprove === '1') {
      this.#acpMode = 'auto';
      this.#applyInitialPreset(presets, ['danger-full-access']);
    } else if (alwaysApprove === '0') {
      this.#acpMode = 'approve';
      if (rawPreset === 'danger-full-access' || rawPreset === 'auto') {
        this.#applyInitialPreset(presets, ['workspace-write', 'read-only']);
      }
    }
  }

  get currentAcpMode() {
    return this.#acpMode;
  }

  options(signal) {
    return this.#serialize(async () => (await this.#state(signal)).options);
  }

  sessionSnapshot(signal) {
    return this.#serialize(async () => {
      const { options: configOptions, selection } = await this.#state(signal);
      const models = await buildGrokModelState(this.ctx, selection, signal);
      return { configOptions, models };
    });
  }

  set(configId, value, signal) {
    return this.#serialize(async () => {
      if (typeof value !== 'string') {
        throw new AcpModelConfigError(`${configId} requires a select value`);
      }

      if (configId === MODE_CONFIG_ID) {
        if (!ACP_MODES.some((mode) => mode.value === value)) {
          throw new AcpModelConfigError(`unknown permission mode: ${value}`);
        }
        this.#applyAcpMode(value);
        return (await this.#state(signal)).options;
      }

      const current = this.model.current();
      if (!current) {
        throw new AcpModelConfigError('this session has no model selection');
      }

      if (configId === MODEL_CONFIG_ID) {
        const state = await this.#state(signal);
        const selected = state.choices.get(value) ?? parseModelSelection(value);
        if (!selected) {
          throw new AcpModelConfigError(`unknown model option: ${value}`);
        }
        await this.#resolveSelection(selected, signal);
        this.model.select(selected);
      } else if (configId === REASONING_CONFIG_ID) {
        if (!value || value.trim().length === 0) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        const info = await this.ctx.llm.resolveModelInfo(current.provider, current.model, signal);
        const ids = info?.reasoning?.efforts.map((effort) => String(effort.id)) ?? [];
        const effortId = value === 'xhigh' && !ids.includes(value) && ids.includes('max') ? 'max' : value;
        if (!ids.includes(effortId)) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        this.model.select(await this.#resolveSelection({
          provider: current.provider,
          model: current.model,
          reasoningEffort: this.ReasoningEffortId(effortId),
        }, signal));
      } else {
        throw new AcpModelConfigError(`unknown session config option: ${configId}`);
      }

      return (await this.#state(signal)).options;
    });
  }

  #applyInitialPreset(presets, candidates) {
    try {
      const options = presets?.catalog()?.options ?? [];
      const preset = candidates.find((candidate) => options.some((option) => option.value === candidate));
      if (preset) presets.set(this.session, preset);
    } catch (error) {
      this.ctx.logger?.warn(`orca-acp: failed to apply the initial Grok permission mode: ${String(error)}`);
    }
  }

  #applyAcpMode(mode) {
    const presets = this.ctx.get('permissionPresets');
    this.#acpMode = mode;
    if (!presets) return;
    const available = new Set((presets.catalog()?.options ?? []).map((opt) => opt.value));
    const candidates = ACP_TO_DSH_PRESETS[mode];
    for (const candidate of candidates) {
      if (available.has(candidate)) {
        try {
          presets.set(this.session, candidate);
        } catch (error) {
          this.ctx.logger?.warn(`orca-acp: failed to set DSH permission preset "${candidate}": ${String(error)}`);
        }
        return;
      }
    }
  }

  #serialize(operation) {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #state(signal) {
    const selected = this.model.current();
    if (!selected) {
      return {
        choices: new Map(),
        options: [this.#modeOption()],
      };
    }

    let resolved;
    let routeAvailable = true;
    try {
      resolved = await this.#resolveSelection(selected, signal);
      this.#hasResolvedState = true;
    } catch (error) {
      if (!this.#hasResolvedState) throw error;
      resolved = selected;
      routeAvailable = false;
    }

    const prefs = readBridgePrefs();
    const allowedProviders = resolveVisibleProviderFilter(prefs);
    const listedProviders = this.ctx.llm.listProviders();

    const choices = new Map();
    const visibleValues = new Set();
    const groups = await Promise.all(
      listedProviders.map(async (provider) => {
        try {
          const models = await this.ctx.llm.listModels(provider.id);
          const visible = !allowedProviders || allowedProviders.has(provider.id);
          const entries = [];
          for (const model of models) {
            const value = `${provider.id}/${model.id}`;
            const selection = { provider: provider.id, model: model.id };
            choices.set(value, selection);
            if (visible) {
              visibleValues.add(value);
              entries.push({
                value,
                name: formatModelDisplayName(provider.id, provider.name, model.name),
                ...(model.description === undefined ? {} : { description: model.description }),
              });
            }
          }
          return { group: provider.id, name: provider.name, options: entries };
        } catch {
          return { group: provider.id, name: provider.name, options: [] };
        }
      }),
    );

    const currentValue = `${resolved.provider}/${resolved.model}`;
    if (!choices.has(currentValue)) {
      choices.set(currentValue, { provider: resolved.provider, model: resolved.model });
    }
    if (!visibleValues.has(currentValue)) {
      let group = groups.find((item) => item.group === resolved.provider);
      if (!group) {
        const providerMeta = listedProviders.find((item) => item.id === resolved.provider);
        group = { group: resolved.provider, name: providerMeta?.name ?? resolved.provider, options: [] };
        groups.push(group);
      }
      group.options.unshift({
        value: currentValue,
        name: formatModelDisplayName(resolved.provider, group.name, resolved.model),
      });
      visibleValues.add(currentValue);
    }

    const sortedGroups = groups
      .map((group, index) => ({ group, index }))
      .filter(({ group }) => group.options.length > 0)
      .sort(
        (left, right) =>
          providerSortRank(left.group.group, resolved.provider) -
            providerSortRank(right.group.group, resolved.provider) || left.index - right.index,
      )
      .map(({ group }) => group);

    const options = [
      {
        id: MODEL_CONFIG_ID,
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue,
        options: sortedGroups,
      },
    ];

    const info = routeAvailable
      ? await this.ctx.llm.resolveModelInfo(resolved.provider, resolved.model, signal)
      : undefined;

    if (info?.reasoning !== undefined) {
      const effortOptions = info.reasoning.efforts
        .filter((effort) => String(effort.id).trim().length > 0)
        .map((effort) => ({
          value: String(effort.id),
          name: effort.name,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        }));

      if (effortOptions.length > 0) {
        const resolvedEffort =
          resolved.reasoningEffort === undefined ? undefined : String(resolved.reasoningEffort);
        const defaultEffort =
          info.reasoning.defaultEffort === undefined ? undefined : String(info.reasoning.defaultEffort);
        const currentEffort = [resolvedEffort, defaultEffort, 'high', 'medium']
          .find((id) => effortOptions.some((option) => option.value === id)) ?? effortOptions[0].value;

        options.push({
          id: REASONING_CONFIG_ID,
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: currentEffort,
          options: effortOptions,
        });
      }
    }

    options.push(this.#modeOption());
    return { choices, options, selection: resolved };
  }

  #modeOption() {
    return {
      id: MODE_CONFIG_ID,
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: this.#acpMode,
      options: ACP_MODES,
    };
  }

  async #resolveSelection(selection, signal) {
    const resolved = await this.ctx.llm.resolveCallConfig(selection, signal);
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
    };
  }
}
