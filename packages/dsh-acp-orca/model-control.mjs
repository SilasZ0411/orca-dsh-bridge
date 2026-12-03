const MODEL_CONFIG_ID = 'model';
const REASONING_CONFIG_ID = 'reasoning_effort';
const MODE_CONFIG_ID = 'mode';
const PROVIDER_DEFAULT_REASONING_VALUE = '';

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
        let selected = state.choices.get(value);
        if (!selected) {
          // Also accept plain "provider/model" if a client passes it directly.
          const slash = value.indexOf('/');
          if (slash > 0 && slash < value.length - 1) {
            selected = { provider: value.slice(0, slash), model: value.slice(slash + 1) };
          }
        }
        if (!selected) {
          throw new AcpModelConfigError(`unknown model option: ${value}`);
        }
        await this.#resolveSelection(selected, signal);
        this.model.select(selected);
      } else if (configId === REASONING_CONFIG_ID) {
        const info = await this.ctx.llm.resolveModelInfo(current.provider, current.model, signal);
        const providerDefault =
          value === PROVIDER_DEFAULT_REASONING_VALUE && info.reasoning?.defaultEffort === undefined;
        if (
          info.reasoning === undefined ||
          (!providerDefault && !info.reasoning.efforts.some((e) => String(e.id) === value))
        ) {
          throw new AcpModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        this.model.select(
          await this.#resolveSelection(
            {
              provider: current.provider,
              model: current.model,
              ...(providerDefault ? {} : { reasoningEffort: this.ReasoningEffortId(value) }),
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

    const choices = new Map();
    const groups = await Promise.all(
      this.ctx.llm.listProviders().map(async (provider) => {
        try {
          const models = await this.ctx.llm.listModels(provider.id);
          const entries = models.map((model) => {
            const value = modelValue(provider.id, model.id);
            const selection = { provider: provider.id, model: model.id };
            choices.set(value, selection);
            return {
              value,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
            };
          });
          return { group: provider.id, name: provider.name, options: entries };
        } catch {
          return { group: provider.id, name: provider.name, options: [] };
        }
      }),
    );

    const currentValue = modelValue(resolved.provider, resolved.model);
    if (!choices.has(currentValue)) {
      choices.set(currentValue, { provider: resolved.provider, model: resolved.model });
      let group = groups.find((item) => item.group === resolved.provider);
      if (!group) {
        group = { group: resolved.provider, name: resolved.provider, options: [] };
        groups.push(group);
      }
      group.options.unshift({ value: currentValue, name: resolved.model });
    }

    const options = [
      {
        id: MODEL_CONFIG_ID,
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue,
        options: groups.filter((group) => group.options.length > 0),
      },
    ];

    const info = routeAvailable
      ? await this.ctx.llm.resolveModelInfo(resolved.provider, resolved.model, signal)
      : undefined;

    if (info?.reasoning !== undefined) {
      options.push({
        id: REASONING_CONFIG_ID,
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue:
          resolved.reasoningEffort === undefined
            ? PROVIDER_DEFAULT_REASONING_VALUE
            : String(resolved.reasoningEffort),
        options: [
          ...(info.reasoning.defaultEffort === undefined
            ? [{ value: PROVIDER_DEFAULT_REASONING_VALUE, name: 'Provider default' }]
            : []),
          ...info.reasoning.efforts.map((effort) => ({
            value: String(effort.id),
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
        ],
      });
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
