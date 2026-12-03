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

function providerBadge(providerId, providerName) {
  switch (providerId) {
    case 'cpa':
      return 'CPA';
    case 'deepseek-account':
      return 'DeepSeek 账号';
    case 'deepseek-official':
      return 'DeepSeek API';
    default:
      return providerName?.trim() || providerId;
  }
}

function formatModelDisplayName(providerId, providerName, modelName) {
  const badge = providerBadge(providerId, providerName);
  return modelName.startsWith(`[${badge}] `) ? modelName : `[${badge}] ${modelName}`;
}

function providerSortRank(providerId, activeProviderId) {
  if (providerId === activeProviderId) return 0;
  if (providerId === 'cpa') return 1;
  if (providerId === 'deepseek-account') return 2;
  if (providerId === 'deepseek-official') return 3;
  return 4;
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
    if (presets) {
      try {
        this.#acpMode = dshPresetToAcpMode(presets.current(session));
      } catch {
        this.#acpMode = 'smart_approve';
      }
    } else {
      this.#acpMode = 'auto';
    }
  }

  get currentAcpMode() {
    return this.#acpMode;
  }

  options(signal) {
    return this.#serialize(async () => (await this.#state(signal)).options);
  }

  set(configId, value, signal) {
    return this.#serialize(async () => {
      if (typeof value !== 'string') {
        throw new AcpModelConfigError(`${configId} requires a select value`);
      }

      if (configId === MODE_CONFIG_ID) {
        if (!ACP_MODES.some((m) => m.value === value)) {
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
        this.model.select(selected);
      } else if (configId === REASONING_CONFIG_ID) {
        if (!value || value.trim().length === 0) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        const info = await this.ctx.llm.resolveModelInfo(current.provider, current.model, signal);
        if (
          info.reasoning === undefined ||
          !info.reasoning.efforts.some((e) => String(e.id) === value)
        ) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        this.model.select(
          await this.#resolveSelection(
            {
              provider: current.provider,
              model: current.model,
              reasoningEffort: this.ReasoningEffortId(value),
            },
            signal,
          ),
        );
      } else {
        throw new AcpModelConfigError(`unknown session config option: ${configId}`);
      }

      return (await this.#state(signal)).options;
    });
  }

  #applyAcpMode(mode) {
    this.#acpMode = mode;
    const presets = this.ctx.get('permissionPresets');
    if (!presets) return;
    const available = new Set((presets.catalog()?.options ?? []).map((opt) => opt.value));
    const candidates = ACP_TO_DSH_PRESETS[mode] ?? [];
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
            const value = modelValue(provider.id, model.id);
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

    const currentValue = modelValue(resolved.provider, resolved.model);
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
        const currentEffort =
          resolvedEffort !== undefined && effortOptions.some((o) => o.value === resolvedEffort)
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
    return { choices, options };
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
