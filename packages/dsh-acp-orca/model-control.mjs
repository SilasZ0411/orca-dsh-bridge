import { formatModelDisplayName, providerSortRank } from './catalog.mjs';
import { readBridgePrefs, resolveAcpDialect, resolveVisibleProviderFilter } from './prefs.mjs';

const MODEL_CONFIG_ID = 'model';
const REASONING_CONFIG_ID = 'reasoning_effort';
const MODE_CONFIG_ID = 'mode';

const ACP_MODES = [
  { value: 'approve', name: 'Ask / Read-Only', description: 'Prompt before running modifying tools' },
  { value: 'smart_approve', name: 'Workspace Write', description: 'Allow workspace edits; ask when needed' },
  { value: 'auto', name: 'Full Access', description: 'Run tools without approval prompts' },
];

const KILO_MODES = [
  { value: 'code', name: 'Code', description: 'Standard coding mode' },
  { value: 'plan', name: 'Plan', description: 'Read-only planning mode' },
];

const ACP_TO_DSH_PRESETS = {
  approve: ['read-only', 'workspace-write'],
  smart_approve: ['workspace-write', 'danger-full-access'],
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

export function shouldAutoApproveAcpPermission(mode, currentPreset) {
  if (mode === 'auto') return true;
  if (mode !== 'code') return false;
  try {
    const preset = currentPreset();
    return preset === 'danger-full-access' || preset === 'auto';
  } catch {
    return false;
  }
}

export class AcpModelConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AcpModelConfigError';
  }
}

function modelValue(provider, model) {
  return JSON.stringify([provider, model]);
}

function parseModelSelection(value) {
  try {
    const parsed = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].trim().length > 0 &&
      parsed[1].trim().length > 0
    ) {
      return { provider: parsed[0].trim(), model: parsed[1].trim() };
    }
  } catch {
    // Fall back to slash-delimited format below.
  }
  const slash = value.indexOf('/');
  if (slash > 0 && slash < value.length - 1) {
    return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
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
    const entries = models.map((model) => ({ model, listed: true }));
    if (isCurrentProvider && currentModelId && !models.some((model) => model.id === currentModel)) {
      entries.push({ model: { id: currentModel, name: currentModel }, listed: false });
    }
    return Promise.all(entries.map(async ({ model, listed }) => {
      let info;
      try {
        info = await ctx.llm.resolveModelInfo(providerId, model.id, signal);
      } catch {
        signal?.throwIfAborted();
      }
      if (!listed && !info) return undefined;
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

  const availableModels = groups.flat().filter(Boolean);
  if (availableModels.length === 0) return undefined;
  const current = availableModels.find((model) => model.modelId === currentModelId) ?? availableModels[0];
  return { currentModelId: current.modelId, availableModels };
}

export class OrcaAcpModelControl {
  #tail = Promise.resolve();
  #hasResolvedState = false;
  #dialect;
  #acpMode;
  #initialCodePreset = 'danger-full-access';
  #useDefaultEffort = false;

  constructor(ctx, session, model, ReasoningEffortId, options = {}) {
    this.ctx = ctx;
    this.session = session;
    this.model = model;
    this.ReasoningEffortId = ReasoningEffortId;
    this.#dialect = options.dialect ?? (options.kiloMode === true ? 'kilo'
      : options.kiloMode === false ? 'goose' : resolveAcpDialect());

    const presets = ctx.get('permissionPresets');
    let rawPreset;
    try {
      rawPreset = presets?.current(session);
    } catch {
      // A preset service without a current preset uses the dialect defaults.
    }
    if (rawPreset && rawPreset !== 'read-only') this.#initialCodePreset = rawPreset;

    if (this.#dialect === 'kilo') {
      this.#acpMode = rawPreset === 'read-only' ? 'plan' : 'code';
    } else {
      this.#acpMode = presets || this.#dialect === 'grok' ? dshPresetToAcpMode(rawPreset) : 'auto';
    }
    if (this.#dialect === 'grok') {
      const alwaysApprove = process.env.ORCA_DSH_ALWAYS_APPROVE;
      if (alwaysApprove === '1') {
        this.#acpMode = 'auto';
        this.#applyInitialGrokPreset(presets, ['danger-full-access']);
      } else if (alwaysApprove === '0') {
        this.#acpMode = 'approve';
        if (rawPreset === 'danger-full-access' || rawPreset === 'auto') {
          this.#applyInitialGrokPreset(presets, ['workspace-write', 'read-only']);
        }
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
      const models = this.#dialect === 'grok'
        ? await buildGrokModelState(this.ctx, selection, signal)
        : undefined;
      return { configOptions, models };
    });
  }

  set(configId, value, signal) {
    return this.#serialize(async () => {
      if (typeof value !== 'string') {
        throw new AcpModelConfigError(`${configId} requires a select value`);
      }

      if (configId === MODE_CONFIG_ID) {
        const validModes = this.#dialect === 'kilo' ? KILO_MODES : ACP_MODES;
        if (!validModes.some((m) => m.value === value)) {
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
        let selected = state.choices.get(value) ?? parseModelSelection(value);
        if (!selected) {
          throw new AcpModelConfigError(`unknown model option: ${value}`);
        }
        await this.#resolveSelection(selected, signal);
        this.#useDefaultEffort = false;
        this.model.select(selected);
      } else if (configId === REASONING_CONFIG_ID) {
        if (!value || value.trim().length === 0) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        const info = await this.ctx.llm.resolveModelInfo(current.provider, current.model, signal);
        if (this.#dialect === 'kilo' && value === 'default') {
          if (info.reasoning === undefined) {
            throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
          }
          this.#useDefaultEffort = true;
          this.model.select(
            await this.#resolveSelection(
              {
                provider: current.provider,
                model: current.model,
                ...(info.reasoning.defaultEffort !== undefined
                  ? { reasoningEffort: info.reasoning.defaultEffort }
                  : {}),
              },
              signal,
            ),
          );
        } else {
          const ids = info.reasoning?.efforts.map((effort) => String(effort.id)) ?? [];
          let effortId = value;
          if (this.#dialect === 'grok' && value === 'xhigh' && !ids.includes(value) && ids.includes('max')) {
            effortId = 'max';
          }
          if (!ids.includes(effortId)) {
            throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
          }
          this.#useDefaultEffort = false;
          this.model.select(
            await this.#resolveSelection(
              {
                provider: current.provider,
                model: current.model,
                reasoningEffort: this.ReasoningEffortId(effortId),
              },
              signal,
            ),
          );
        }
      } else {
        throw new AcpModelConfigError(`unknown session config option: ${configId}`);
      }

      return (await this.#state(signal)).options;
    });
  }

  #formatModelValue(providerId, modelId) {
    return this.#dialect === 'goose' ? modelValue(providerId, modelId) : `${providerId}/${modelId}`;
  }

  #formatModelName(providerId, providerName, modelName) {
    return this.#dialect === 'kilo'
      ? `${providerId}/${modelName}`
      : formatModelDisplayName(providerId, providerName, modelName);
  }

  #applyInitialGrokPreset(presets, candidates) {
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
    if (mode === 'plan') {
      if (!presets?.catalog()?.options?.some((option) => option.value === 'read-only')) {
        throw new AcpModelConfigError('Plan mode requires the DSH read-only permission preset');
      }
      const previous = presets.current(this.session);
      try {
        presets.set(this.session, 'read-only');
      } catch (error) {
        // DSH applies a preset through several setters, which may fail partway.
        try {
          if (presets.current(this.session) !== previous) presets.set(this.session, previous);
        } catch (rollbackError) {
          throw new AcpModelConfigError(
            `Failed to apply read-only and restore the previous DSH permission preset: ${error}; ${rollbackError}`,
          );
        }
        throw new AcpModelConfigError(`Failed to apply DSH read-only permission preset: ${error}`);
      }
      this.#acpMode = mode;
      return;
    }

    this.#acpMode = mode;
    if (!presets) return;
    const available = new Set((presets.catalog()?.options ?? []).map((opt) => opt.value));
    const candidates = this.#dialect === 'kilo'
      ? [...new Set([this.#initialCodePreset, 'danger-full-access', 'workspace-write'])]
      : (ACP_TO_DSH_PRESETS[mode] ?? []);
    for (const candidate of candidates) {
      if (available.has(candidate)) {
        try {
          presets.set(this.session, candidate);
        } catch (error) {
          this.ctx.logger.warn(`orca-acp: failed to set DSH permission preset "${candidate}": ${String(error)}`);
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
            const value = this.#formatModelValue(provider.id, model.id);
            const selection = { provider: provider.id, model: model.id };
            choices.set(value, selection);
            if (visible) {
              visibleValues.add(value);
              entries.push({
                value,
                name: this.#formatModelName(provider.id, provider.name, model.name),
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

    const currentValue = this.#formatModelValue(resolved.provider, resolved.model);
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
        name: this.#formatModelName(resolved.provider, group.name, resolved.model),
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
        if (this.#dialect === 'kilo' && !effortOptions.some((o) => o.value === 'default')) {
          effortOptions.push({ value: 'default', name: 'Default' });
        }

        const resolvedEffort =
          resolved.reasoningEffort === undefined ? undefined : String(resolved.reasoningEffort);
        const defaultEffort =
          info.reasoning.defaultEffort === undefined ? undefined : String(info.reasoning.defaultEffort);
        const currentEffort =
          this.#dialect === 'kilo' && this.#useDefaultEffort
            ? 'default'
            : resolvedEffort !== undefined && effortOptions.some((o) => o.value === resolvedEffort)
              ? resolvedEffort
              : defaultEffort !== undefined && effortOptions.some((o) => o.value === defaultEffort)
                ? defaultEffort
                : (effortOptions.find((o) => o.value === 'high')?.value ??
                  effortOptions.find((o) => o.value === 'medium')?.value ??
                  effortOptions[0].value);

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
      options: this.#dialect === 'kilo' ? KILO_MODES : ACP_MODES,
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
