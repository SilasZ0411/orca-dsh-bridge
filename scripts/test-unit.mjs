import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { turnEndToStopReason } from '../packages/dsh-acp-orca/content.mjs';
import { buildGrokModelStateFromCatalog, parsePatchProviders } from '../packages/dsh-acp-orca/catalog.mjs';
import { AcpMcpConfigError, mountAcpMcpServers } from '../packages/dsh-acp-orca/mcp.mjs';
import { AcpModelConfigError, buildGrokModelState, OrcaAcpModelControl, shouldAutoApproveAcpPermission } from '../packages/dsh-acp-orca/model-control.mjs';
import { isGrokDialect, isKiloDialect, readBridgePrefs, resolveAcpDialect } from '../packages/dsh-acp-orca/prefs.mjs';
import { createStartupReadyGate } from '../packages/dsh-acp-orca/readiness.mjs';
import { withAcpTestClient } from './verify-acp-e2e.mjs';
import {
  assistantUpdates,
  classifyToolKind,
  toolCallUpdate,
  toolResultUpdate,
} from '../packages/dsh-acp-orca/updates.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

async function testLauncherVersion() {
  const version = execFileSync(process.execPath, [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), '--version'], {
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
  assert.equal(version, '1.42.0');
}

function testGrokLauncherInvocation() {
  const installDir = mkdtempSync(join(tmpdir(), 'orca-dsh-launcher-'));
  try {
    mkdirSync(join(installDir, 'lib'));
    writeFileSync(join(installDir, 'package.json'), '{}');
    writeFileSync(join(installDir, 'lib', 'profile-boot.js'), '');
    const probePath = join(installDir, 'probe.mjs');
    writeFileSync(probePath, `import { basename } from 'node:path';
if (process.argv[1] && basename(process.argv[1]) === 'dsh-acp-runner.mjs') {
  const observed = {
    guarded: process.execArgv.some((arg) => arg.endsWith('/stdout-guard.mjs')),
    invocation: process.env.ORCA_DSH_INVOCATION_SLOT,
    slot: process.env.ORCA_DSH_SLOT,
    alwaysApprove: process.env.ORCA_DSH_ALWAYS_APPROVE,
  };
  await new Promise((resolve) => process.stdout.write(JSON.stringify(observed), resolve));
  process.exit(0);
}
`);
    const baseEnv = {
      ...process.env,
      NODE_OPTIONS: `--import=${pathToFileURL(probePath).href}`,
      ORCA_DSH_INSTALL_DIR: installDir,
    };
    for (const key of ['ORCA_DSH_INVOCATION_SLOT', 'ORCA_DSH_SLOT', 'ORCA_DSH_ALWAYS_APPROVE']) delete baseEnv[key];
    const launch = (args, env = {}) => JSON.parse(execFileSync(
      process.execPath, [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), ...args], {
        encoding: 'utf8', timeout: 10000, env: { ...baseEnv, ...env },
      },
    ));
    assert.deepEqual(launch(['agent', '--plugin-dir', 'example', 'stdio']), {
      guarded: true, invocation: 'grok', alwaysApprove: '0',
    });
    assert.deepEqual(launch(['agent', '--always-approve', 'stdio']), {
      guarded: true, invocation: 'grok', alwaysApprove: '1',
    });
    assert.deepEqual(launch(['agent', '--always-approve', 'stdio'], {
      ORCA_DSH_SLOT: 'kilo', ORCA_DSH_ALWAYS_APPROVE: '0',
    }), { guarded: true, invocation: 'grok', slot: 'kilo', alwaysApprove: '0' });
    assert.deepEqual(launch(['acp']), { guarded: true });
  } finally {
    rmSync(installDir, { recursive: true, force: true });
  }
}

async function testToolClassificationAndUpdates() {
  assert.equal(classifyToolKind('read'), 'read');
  assert.equal(classifyToolKind('edit'), 'edit');
  assert.equal(classifyToolKind('grep'), 'search');
  assert.equal(classifyToolKind('bash'), 'execute');
  assert.equal(classifyToolKind('run_code'), 'execute');
  assert.equal(classifyToolKind('web_fetch'), 'fetch');
  assert.equal(classifyToolKind('lingshu_recall'), 'read');
  assert.equal(classifyToolKind('custom_unknown_xyz'), 'other');

  const call = toolCallUpdate({
    data: {
      callId: 'call-1',
      name: 'read',
      arguments: JSON.stringify({ file_path: '/workspace/package.json', line: 10 }),
    },
  });
  assert.equal(call.sessionUpdate, 'tool_call');
  assert.equal(call.kind, 'read');
  assert.equal(call._meta.goose.toolCall.toolName, 'read');
  assert.equal(call._meta['x.ai/tool'].name, 'read');
  assert.deepEqual(call.locations, [{ path: '/workspace/package.json', line: 10 }]);

  const result = await toolResultUpdate(
    { get: () => undefined },
    {
      data: {
        message: {
          toolCallId: 'call-1',
          isError: false,
          content: [{ type: 'text', text: 'ok output' }],
        },
      },
    },
    async (_ctx, block) => (block.type === 'text' ? { type: 'text', text: block.text } : undefined),
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.rawOutput.stdout, 'ok output');
  assert.equal(result.rawOutput.exitCode, 0);
}

async function testAssistantStreamingDedup() {
  const event = {
    data: {
      message: {
        id: 'msg-1',
        content: [
          { type: 'reasoning', text: 'thinking...' },
          { type: 'text', text: 'final answer' },
        ],
      },
    },
  };
  const fakeBlockToAcp = async (_ctx, block) =>
    block.type === 'text' ? { type: 'text', text: block.text } : undefined;
  const fakeCtx = { get: () => undefined };
  const fakeSession = { requestContext: () => undefined };

  const full = await assistantUpdates(fakeCtx, fakeSession, event, fakeBlockToAcp, {
    skipStreamedText: false,
    skipStreamedReasoning: false,
    includeUsage: false,
  });
  assert.equal(full.length, 2);

  const deduped = await assistantUpdates(fakeCtx, fakeSession, event, fakeBlockToAcp, {
    skipStreamedText: true,
    skipStreamedReasoning: true,
    includeUsage: false,
  });
  assert.equal(deduped.length, 0);
}

async function testModelAndModeControl() {
  let activeSelection = { provider: 'cpa', model: 'kimi-k3' };
  let activePreset = 'workspace-write';

  const ctx = {
    logger: { warn: () => {} },
    llm: {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek API' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
        { id: 'cpa', name: 'CPA' },
      ],
      listModels: async (providerId) => {
        if (providerId === 'cpa') {
          return [
            { id: 'kimi-k3', name: 'kimi-k3' },
            { id: 'qwen4-max', name: 'qwen4-max' },
          ];
        }
        return [
          { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
          { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
        ];
      },
      resolveCallConfig: async (sel) => ({ ...sel }),
      resolveModelInfo: async (providerId, modelId) => {
        if (providerId === 'cpa' && modelId === 'qwen4-max') {
          return {
            reasoning: {
              defaultEffort: undefined,
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
                { id: 'xhigh', name: 'Extra high' },
              ],
            },
          };
        }
        return {
          reasoning: {
            defaultEffort: 'low',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
        };
      },
    },
    get: (service) => {
      if (service === 'permissionPresets') {
        return {
          current: () => activePreset,
          catalog: () => ({
            options: [
              { value: 'read-only' },
              { value: 'workspace-write' },
              { value: 'danger-full-access' },
            ],
          }),
          set: (_session, preset) => {
            activePreset = preset;
          },
        };
      }
      return undefined;
    },
  };

  const modelHandle = {
    current: () => activeSelection,
    select: (next) => {
      activeSelection = next;
    },
  };

  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH;
  const prevProviders = process.env.ORCA_DSH_PROVIDERS;
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-unit-'));

  try {
    process.env.ORCA_DSH_PREFS_PATH = join(tmpDir, 'nonexistent-prefs.json');
    delete process.env.ORCA_DSH_PROVIDERS;
    const ctrl = new OrcaAcpModelControl(ctx, {}, modelHandle, (v) => v);
    const initial = await ctrl.options();
    assert.equal(initial.find((o) => o.category === 'mode')?.currentValue, 'smart_approve');

    const modelOpt = initial.find((o) => o.category === 'model');
    assert.deepEqual(
      modelOpt?.options.map((g) => g.group),
      ['cpa', 'deepseek-account', 'deepseek-official'],
    );
    assert.equal(modelOpt?.options[0]?.options[0]?.name, '[CPA] kimi-k3');
    assert.equal(modelOpt?.options[1]?.options[0]?.name, '[DeepSeek 账号] DeepSeek-V4.1-Flash');
    assert.equal(modelOpt?.options[2]?.options[0]?.name, '[DeepSeek API] DeepSeek-V4.1-Flash');

    const afterMode = await ctrl.set('mode', 'auto');
    assert.equal(afterMode.find((o) => o.category === 'mode')?.currentValue, 'auto');
    assert.equal(activePreset, 'danger-full-access');

    // Switching to model without defaultEffort must NOT emit empty string option or currentValue.
    const afterModel = await ctrl.set('model', JSON.stringify(['cpa', 'qwen4-max']));
    assert.equal(afterModel.find((o) => o.category === 'model')?.currentValue, JSON.stringify(['cpa', 'qwen4-max']));
    const qwenEffortOpt = afterModel.find((o) => o.category === 'thought_level');
    assert.equal(qwenEffortOpt?.currentValue, 'high');
    assert.ok(qwenEffortOpt?.options.every((o) => o.value.length > 0));
    await assert.rejects(() => ctrl.set('reasoning_effort', ''), AcpModelConfigError);

    const afterEffort = await ctrl.set('reasoning_effort', 'xhigh');
    assert.equal(afterEffort.find((o) => o.category === 'thought_level')?.currentValue, 'xhigh');
  } finally {
    if (prevPrefsPath === undefined) delete process.env.ORCA_DSH_PREFS_PATH;
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefsPath;
    if (prevProviders === undefined) delete process.env.ORCA_DSH_PROVIDERS;
    else process.env.ORCA_DSH_PROVIDERS = prevProviders;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testProviderVisibilityFilterAndCrossProviderSwitch() {
  let activeSelection = { provider: 'cpa', model: 'kimi-k3' };
  const ctx = {
    logger: { warn: () => {} },
    llm: {
      listProviders: () => [
        { id: 'cpa', name: 'CPA' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
        { id: 'deepseek-official', name: 'DeepSeek API' },
      ],
      listModels: async (providerId) =>
        providerId === 'cpa'
          ? [{ id: 'kimi-k3', name: 'kimi-k3' }]
          : [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
      resolveCallConfig: async (sel) => ({ ...sel }),
      resolveModelInfo: async () => ({
        reasoning: {
          defaultEffort: 'high',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
        },
      }),
    },
    get: () => undefined,
  };
  const modelHandle = {
    current: () => activeSelection,
    select: (next) => {
      activeSelection = next;
    },
  };

  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH;
  const prevProviders = process.env.ORCA_DSH_PROVIDERS;
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-prefs-'));

  try {
    const prefsFile = join(tmpDir, 'orca-bridge-prefs.json');
    writeFileSync(
      prefsFile,
      JSON.stringify({ version: 1, visibleProviders: ['cpa'], defaultSelection: null }),
      'utf8',
    );
    process.env.ORCA_DSH_PREFS_PATH = prefsFile;
    delete process.env.ORCA_DSH_PROVIDERS;
    const ctrl = new OrcaAcpModelControl(ctx, {}, modelHandle, (v) => v);
    const filtered = await ctrl.options();
    const groups = filtered.find((o) => o.category === 'model')?.options ?? [];
    assert.deepEqual(
      groups.map((g) => g.group),
      ['cpa'],
    );

    // Restoring or selecting a model from a hidden provider must still succeed and keep currentValue visible.
    const switched = await ctrl.set('model', JSON.stringify(['deepseek-account', 'deepseek-v4-pro']));
    const switchedOpt = switched.find((o) => o.category === 'model');
    assert.equal(switchedOpt?.currentValue, JSON.stringify(['deepseek-account', 'deepseek-v4-pro']));
    assert.equal(switchedOpt?.options.some((g) => g.group === 'deepseek-account'), true);
  } finally {
    if (prevPrefsPath === undefined) delete process.env.ORCA_DSH_PREFS_PATH;
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefsPath;
    if (prevProviders === undefined) delete process.env.ORCA_DSH_PROVIDERS;
    else process.env.ORCA_DSH_PROVIDERS = prevProviders;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testMcpValidationAndStopReason() {
  assert.equal(turnEndToStopReason({ kind: 'completed' }), 'end_turn');
  assert.equal(turnEndToStopReason({ kind: 'max-tokens' }), 'max_tokens');
  assert.equal(turnEndToStopReason({ kind: 'interrupted' }), 'cancelled');

  await assert.rejects(
    () =>
      mountAcpMcpServers(
        { plugin: async () => {} },
        [{ name: 'bad', command: 'relative-bin', args: [], env: [] }],
        '/workspace',
        { Config: (x) => x },
      ),
    AcpMcpConfigError,
  );
}

async function testManifestJsonIntegrity() {
  const manifest = JSON.parse(readFileSync(join(projectRoot, 'orca-plugin', 'orca-plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.id, 'orca-dsh-bridge');
  assert.equal(manifest.execution, 'trusted-worker');
}

function parseKiloVerboseLikeOrca(output) {
  const lines = output.split(/\r?\n/);
  const entries = new Map();
  const isClosing = (line, first) => line.trimEnd() === '}' || (first && line.trimEnd() === '{}');
  for (let i = 0; i < lines.length; i++) {
    const id = (lines[i] ?? '').split(' \u2014 ')[0].trim();
    const slash = id.indexOf('/');
    if (!(slash > 0 && slash < id.length - 1 && !/\s/.test(id) && !id.startsWith('{'))) continue;
    let meta;
    if (lines[i + 1]?.startsWith('{')) {
      const start = i + 1;
      let end = start;
      while (end < lines.length && !isClosing(lines[end] ?? '', end === start)) end++;
      i = end;
      meta = JSON.parse(lines.slice(start, end + 1).join('\n'));
    }
    if (!entries.has(id)) entries.set(id, { id, meta });
  }
  return [...entries.values()];
}

async function testKiloModelsVerboseCli() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-models-'));

  try {
    const dshHome = join(tmpDir, 'dsh-home');
    const profileDir = join(dshHome, 'profiles', 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'desktop-test' }), 'utf8');
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        '---',
        '- id: earlier-entry',
        '  name: "id: llm-pi-ai"',
        '  config:',
        '    note: |+',
        '      id: llm-pi-ai',
        '      providers:',
        '        decoy:',
        '          models:',
        '            - id: fake-model',
        '              name: SHOULD_NOT_LEAK_BLOCK',
        '    providers: {decoy: {models: [{id: phantom, name: SHOULD_NOT_LEAK_HEADER_SCALAR}]}}',
        '- id: llm-pi-ai',
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        '  config:',
        '    providers:',
        '      cpa:',
        '        api: openai-responses',
        '        baseURL: https://example.invalid/v1',
        '        "reasoning": "low"',
        '        headers:',
        '          Authorization: Bearer dummy-secret-value',
        '          name: SHOULD_NOT_LEAK_HEADER',
        '        models:',
        '        - id: kimi-k3',
        '          name: kimi-k3',
        '          auth:',
        '            name: SHOULD_NOT_LEAK_AUTH',
        '          reasoningEfforts:',
        '            low: low',
        '            high: high',
        '            max: max',
        '        - id: hy4-flash-free',
        '          name: hy4-flash-free',
        '          reasoningEfforts: {"high": high}',
        '      second:',
        "        'reasoning': 'minimal'",
        '        models: [{id: sample, name: "Quoted # model", reasoningEfforts: {high: high, minimal: minimal}}]',
        '...',
      ].join('\n') + '\n',
      'utf8',
    );
    const prefsFile = join(tmpDir, 'prefs.json');

    const outAll = execFileSync(process.execPath, [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), 'models', '--verbose'], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        ORCA_DSH_PROFILE: 'desktop',
        ORCA_DSH_PREFS_PATH: prefsFile,
        ORCA_DSH_PROVIDERS: '',
      },
    });
    assert.ok(!outAll.includes('SHOULD_NOT_LEAK'), 'nested auth/headers keys must not leak into models --verbose');
    assert.ok(!outAll.includes('dummy-secret-value'), 'header values must not leak into models --verbose');

    const parsedAll = parseKiloVerboseLikeOrca(outAll);
    const kimi = parsedAll.find((e) => e.id === 'cpa/kimi-k3');
    const hy4Free = parsedAll.find((e) => e.id === 'cpa/hy4-flash-free');
    const dsAccount = parsedAll.find((e) => e.id === 'deepseek-account/deepseek-v4-pro');
    const dsOfficial = parsedAll.find((e) => e.id === 'deepseek-official/deepseek-flash');
    assert.ok(kimi, 'must output cpa/kimi-k3');
    assert.equal(kimi.meta.name, 'kimi-k3', 'nested auth.name must not overwrite model name');
    assert.deepEqual(Object.keys(kimi.meta.variants ?? {}), ['low', 'high', 'max']);
    assert.ok(hy4Free, 'must output cpa/hy4-flash-free');
    assert.deepEqual(Object.keys(hy4Free.meta.variants ?? {}), ['high']);
    assert.deepEqual(parsedAll.find((e) => e.id === 'second/sample')?.meta, {
      name: 'Quoted # model',
      variants: { minimal: {}, high: {} },
    });
    assert.deepEqual(Object.keys(parsedAll.find((e) => e.id === 'second/sample').meta.variants), ['minimal', 'high']);
    assert.ok(!parsedAll.some((e) => e.id.startsWith('decoy/')));
    assert.ok(dsAccount && dsOfficial, 'must include built-in DeepSeek providers');

    const outFiltered = execFileSync(
      process.execPath,
      [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), 'models', '--verbose'],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          ORCA_DSH_PROFILE: 'desktop',
          ORCA_DSH_PREFS_PATH: prefsFile,
          ORCA_DSH_PROVIDERS: 'deepseek-account',
        },
      },
    );
    const parsedFiltered = parseKiloVerboseLikeOrca(outFiltered);
    assert.equal(parsedFiltered.length, 2);
    assert.ok(parsedFiltered.every((e) => e.id.startsWith('deepseek-account/')));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseGrokModelsLikeOrca(output) {
  const [header, ...rows] = output.trimEnd().split(/\r?\n/);
  assert.equal(header, 'Available models:');
  return rows.map((row) => {
    const match = /^(?:\* (\S+) \(default\)|- (\S+))$/.exec(row);
    assert.ok(match, `unrecognized Grok model row: ${row}`);
    return { id: match[1] ?? match[2], isDefault: match[1] !== undefined };
  });
}

function testGrokModelsCli() {
  const dshHome = mkdtempSync(join(tmpdir(), 'orca-dsh-grok-models-'));
  const prefsPath = join(dshHome, 'prefs.json');
  const oldPrefsPath = process.env.ORCA_DSH_PREFS_PATH;
  try {
    const profileDir = join(dshHome, 'profiles', 'acp');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      'id: llm-pi-ai',
      'config:',
      '  providers:',
      '    cpa:',
      '      models: [{id: first}, {id: second}]',
    ].join('\n'));
    const listModels = (providers = 'cpa') => execFileSync(
      process.execPath, [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), 'models'], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          ORCA_DSH_PROFILE: 'acp',
          ORCA_DSH_PREFS_PATH: prefsPath,
          ORCA_DSH_PROVIDERS: providers,
        },
      },
    );
    process.env.ORCA_DSH_PREFS_PATH = prefsPath;
    assert.equal(readBridgePrefs().launchSlot, 'grok');
    assert.equal(listModels(), 'Available models:\n- cpa/first\n- cpa/second\n');

    writeFileSync(prefsPath, JSON.stringify({
      launchSlot: 'invalid',
      defaultSelection: { provider: 'cpa', model: 'second' },
    }));
    assert.equal(readBridgePrefs().launchSlot, 'grok');
    const output = listModels();
    assert.equal(output, 'Available models:\n- cpa/first\n* cpa/second (default)\n');
    assert.deepEqual(parseGrokModelsLikeOrca(output), [
      { id: 'cpa/first', isDefault: false },
      { id: 'cpa/second', isDefault: true },
    ]);
    assert.ok(parseGrokModelsLikeOrca(listModels('deepseek-official')).every((model) => !model.isDefault));
    assert.equal(listModels('unknown'), 'Available models:\n');

    for (const launchSlot of ['grok', 'kilo', 'goose']) {
      writeFileSync(prefsPath, JSON.stringify({ launchSlot }));
      assert.equal(readBridgePrefs().launchSlot, launchSlot);
    }
  } finally {
    setTestEnv('ORCA_DSH_PREFS_PATH', oldPrefsPath);
    rmSync(dshHome, { recursive: true, force: true });
  }
}

function testGrokCatalogMetadata() {
  const catalog = parsePatchProviders(`id: llm-pi-ai
config:
  providers:
    cpa:
      models:
      - {id: integer, contextWindow: 65536, reasoningEfforts: {low: low, high: high}, description: Example model}
      - {id: numeric-string, contextWindow: '128000'}
      - {id: fraction, contextWindow: 1.5}
      - {id: negative, contextWindow: -1024}
      - {id: zero, contextWindow: 0}
      - {id: unsafe, contextWindow: 9007199254740992}
      - {id: other-string, contextWindow: '1e6'}
      - {id: spaced-string, contextWindow: ' 64 '}
      - {id: missing}
`);
  assert.deepEqual(catalog[0].models.filter((model) => 'contextWindow' in model).map(({ id, contextWindow }) =>
    [id, contextWindow]), [['integer', 65536], ['numeric-string', 128000]]);
  const state = buildGrokModelStateFromCatalog(catalog, 'cpa/numeric-string');
  assert.equal(state.currentModelId, 'cpa/numeric-string');
  assert.deepEqual(state.availableModels[0], {
    modelId: 'cpa/integer', name: '[CPA] integer', description: 'Example model',
    _meta: {
      supportsReasoningEffort: true,
      reasoningEffort: 'high',
      reasoningEfforts: [{value: 'high', label: 'high', default: true}, {value: 'low', label: 'low'}],
      totalContextTokens: 65536,
    },
  });
  assert.deepEqual(state.availableModels[1]._meta, { supportsReasoningEffort: false, totalContextTokens: 128000 });
  assert.equal(buildGrokModelStateFromCatalog(catalog, 'missing/current').currentModelId, 'cpa/integer');
  assert.equal(buildGrokModelStateFromCatalog([], undefined), undefined);
}

async function testGrokDialectModelControl() {
  let selection = { provider: 'cpa', model: 'glm-5.3' };
  const select = (next) => { selection = next; };
  const llm = {
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'deepseek-account', name: 'DeepSeek Account' },
      { id: 'cpa', name: 'Proxy' },
    ],
    listModels: async (provider) => ({
      cpa: [{ id: 'glm-5.3', name: 'GLM-5.3', description: 'CPA model' }, { id: 'step-5', name: 'step-5' }],
      'deepseek-account': [{ id: 'example', name: 'Example' }],
      'deepseek-official': [{ id: 'plain', name: 'Plain' }, { id: 'unavailable', name: 'Unavailable' }],
    })[provider],
    resolveCallConfig: async (route) => ({ ...route }),
    resolveModelInfo: async (_provider, model) => {
      if (model === 'unavailable') throw new Error('model info unavailable');
      return {
        context: { contextWindow: model === 'glm-5.3' ? 200000 : 1.5 },
        reasoning: {
          defaultEffort: model === 'example' ? 'max' : 'missing',
          efforts: {
            'glm-5.3': [{ id: 'max', name: 'Max', description: 'Extended reasoning' }],
            'step-5': [{ id: ' ', name: 'Blank' }, { id: ' medium ', name: 'Medium' }, { id: 'high', name: 'High' }],
            example: [{ id: 'max', name: 'Max' }, { id: 'xhigh', name: 'Extra high' }],
            plain: [],
          }[model],
        },
      };
    },
  };
  const ctx = { get: () => undefined, llm };
  const model = { current: () => selection, select };
  const ctrl = new OrcaAcpModelControl(ctx, {}, model, (value) => value, { dialect: 'grok' });
  const keys = ['ORCA_DSH_PREFS_PATH', 'ORCA_DSH_PROVIDERS'];
  const previous = keys.map((key) => process.env[key]);
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-grok-unit-'));
  const prefsPath = join(tmpDir, 'prefs.json');
  try {
    process.env.ORCA_DSH_PREFS_PATH = prefsPath;
    delete process.env.ORCA_DSH_PROVIDERS;
    const { configOptions, models } = await ctrl.sessionSnapshot();
    const modelOption = configOptions.find((option) => option.id === 'model');
    assert.equal(modelOption.currentValue, 'cpa/glm-5.3');
    assert.deepEqual(modelOption.options.flatMap((group) => group.options).map(({ value, name }) => [value, name]), [
      ['cpa/glm-5.3', '[CPA] GLM-5.3'], ['cpa/step-5', '[CPA] step-5'],
      ['deepseek-account/example', '[DeepSeek 账号] Example'],
      ['deepseek-official/plain', '[DeepSeek API] Plain'], ['deepseek-official/unavailable', '[DeepSeek API] Unavailable'],
    ]);
    assert.equal(models.currentModelId, 'cpa/glm-5.3');
    assert.deepEqual(models.availableModels[0], {
      modelId: 'cpa/glm-5.3', name: '[CPA] GLM-5.3', description: 'CPA model',
      _meta: {
        supportsReasoningEffort: true,
        reasoningEffort: 'max',
        reasoningEfforts: [{ value: 'max', label: 'Max', description: 'Extended reasoning', default: true }],
        totalContextTokens: 200000,
      },
    });
    assert.deepEqual(models.availableModels[1]._meta, {
      supportsReasoningEffort: true,
      reasoningEffort: 'high',
      reasoningEfforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High', default: true }],
    });
    assert.deepEqual(models.availableModels[2]._meta.reasoningEfforts, [
      { value: 'max', label: 'Max', default: true }, { value: 'xhigh', label: 'Extra high' },
    ]);
    assert.deepEqual(models.availableModels.slice(3).map((entry) => entry._meta), [
      { supportsReasoningEffort: false }, { supportsReasoningEffort: false },
    ]);
    const goose = new OrcaAcpModelControl(ctx, {}, model, (value) => value, { kiloMode: false });
    assert.equal((await goose.sessionSnapshot()).models, undefined);
    await ctrl.set('reasoning_effort', 'xhigh');
    assert.equal(selection.reasoningEffort, 'max');
    for (const invalid of ['', ' ', 'bogus', 'default']) {
      await assert.rejects(ctrl.set('reasoning_effort', invalid), AcpModelConfigError);
    }
    await ctrl.set('model', 'cpa/step-5');
    await assert.rejects(ctrl.set('reasoning_effort', 'xhigh'), AcpModelConfigError);
    await ctrl.set('model', 'deepseek-account/example');
    await ctrl.set('reasoning_effort', 'xhigh');
    assert.equal(selection.reasoningEffort, 'xhigh');

    select({ provider: 'cpa', model: 'glm-5.3' });
    writeFileSync(prefsPath, JSON.stringify({ visibleProviders: ['deepseek-account'] }));
    const filtered = (await ctrl.sessionSnapshot()).models;
    assert.equal(filtered.currentModelId, 'cpa/glm-5.3');
    assert.deepEqual(filtered.availableModels.map((entry) => entry.modelId), ['cpa/glm-5.3', 'deepseek-account/example']);
    assert.equal((await buildGrokModelState(ctx, { provider: 'unknown', model: 'unavailable' })).currentModelId,
      'deepseek-account/example');
    assert.equal(await buildGrokModelState({ llm: { listProviders: () => [] } }, {}), undefined);
  } finally {
    keys.forEach((key, index) => setTestEnv(key, previous[index]));
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testGrokInitialPermissionModes() {
  const previous = process.env.ORCA_DSH_ALWAYS_APPROVE;
  try {
    for (const [env, before, choices, after, mode, approvals] of [
      ['1', 'read-only', ['read-only', 'danger-full-access'], 'danger-full-access', 'auto', true],
      ['1', 'read-only', ['read-only'], 'read-only', 'auto', true],
      ['0', 'danger-full-access', ['read-only', 'workspace-write'], 'workspace-write', 'approve', false],
      ['0', 'auto', ['read-only'], 'read-only', 'approve', false],
      ['0', 'workspace-write', ['read-only', 'workspace-write'], 'workspace-write', 'approve', false],
      [undefined, 'workspace-write', ['workspace-write'], 'workspace-write', 'smart_approve', false],
    ]) {
      setTestEnv('ORCA_DSH_ALWAYS_APPROVE', env);
      let preset = before;
      const presets = {
        current: () => preset,
        catalog: () => ({ options: choices.map((value) => ({ value })) }),
        set: (_session, value) => { preset = value; },
      };
      const ctrl = new OrcaAcpModelControl({ get: () => presets }, {}, {}, (value) => value, { dialect: 'grok' });
      assert.equal(preset, after);
      assert.equal(ctrl.currentAcpMode, mode);
      assert.equal(shouldAutoApproveAcpPermission(ctrl.currentAcpMode, presets.current), approvals);
    }
  } finally {
    setTestEnv('ORCA_DSH_ALWAYS_APPROVE', previous);
  }
}

async function testKiloDialectModelAndModeControl() {
  let activeSelection = { provider: 'cpa', model: 'kimi-k3' };
  let activePreset = 'workspace-write';

  const ctx = {
    logger: { warn: () => {} },
    llm: {
      listProviders: () => [
        { id: 'cpa', name: 'CPA' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
      ],
      listModels: async (providerId) =>
        providerId === 'cpa'
          ? [
              { id: 'kimi-k3', name: 'kimi-k3' },
              { id: 'qwen4-max', name: 'qwen4-max' },
            ]
          : [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
      resolveCallConfig: async (sel) => ({ ...sel }),
      resolveModelInfo: async (_providerId, modelId) =>
        modelId === 'qwen4-max'
          ? {
              reasoning: {
                defaultEffort: undefined,
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'high', name: 'High' },
                  { id: 'xhigh', name: 'Extra high' },
                ],
              },
            }
          : {
              reasoning: {
                defaultEffort: 'high',
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'high', name: 'High' },
                  { id: 'max', name: 'Max' },
                ],
              },
            },
    },
    get: (service) => {
      if (service === 'permissionPresets') {
        return {
          current: () => activePreset,
          catalog: () => ({
            options: [
              { value: 'read-only' },
              { value: 'workspace-write' },
              { value: 'danger-full-access' },
            ],
          }),
          set: (_session, preset) => {
            activePreset = preset;
          },
        };
      }
      return undefined;
    },
  };
  const modelHandle = {
    current: () => activeSelection,
    select: (next) => {
      activeSelection = next;
    },
  };

  const prevPrefsPath = process.env.ORCA_DSH_PREFS_PATH;
  const prevProviders = process.env.ORCA_DSH_PROVIDERS;
  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-kilo-unit-'));

  try {
    process.env.ORCA_DSH_PREFS_PATH = join(tmpDir, 'prefs.json');
    delete process.env.ORCA_DSH_PROVIDERS;
    const ctrl = new OrcaAcpModelControl(ctx, {}, modelHandle, (v) => v, { kiloMode: true });
    const initial = await ctrl.options();
    assert.equal(initial.find((o) => o.category === 'mode')?.currentValue, 'code');
    assert.deepEqual(
      initial.find((o) => o.category === 'mode')?.options.map((m) => m.value),
      ['code', 'plan'],
    );
    const modelOpt = initial.find((o) => o.category === 'model');
    assert.equal(modelOpt?.currentValue, 'cpa/kimi-k3');
    assert.equal(modelOpt?.options[1]?.options[0]?.name, 'deepseek-account/DeepSeek-V4-Pro');

    await ctrl.set('mode', 'plan');
    assert.equal(ctrl.currentAcpMode, 'plan');
    assert.equal(activePreset, 'read-only');
    assert.equal(shouldAutoApproveAcpPermission(ctrl.currentAcpMode, () => 'danger-full-access'), false);
    await ctrl.set('mode', 'code');
    assert.equal(activePreset, 'workspace-write');

    const switchedModel = await ctrl.set('model', 'cpa/qwen4-max');
    const effortOpt = switchedModel.find((o) => o.category === 'thought_level');
    assert.equal(effortOpt?.currentValue, 'high');
    assert.ok(effortOpt?.options.some((o) => o.value === 'default'));

    const defaultEffortRes = await ctrl.set('reasoning_effort', 'default');
    assert.equal(defaultEffortRes.find((o) => o.category === 'thought_level')?.currentValue, 'default');

    const explicitEffortRes = await ctrl.set('reasoning_effort', 'xhigh');
    assert.equal(explicitEffortRes.find((o) => o.category === 'thought_level')?.currentValue, 'xhigh');
  } finally {
    if (prevPrefsPath === undefined) delete process.env.ORCA_DSH_PREFS_PATH;
    else process.env.ORCA_DSH_PREFS_PATH = prevPrefsPath;
    if (prevProviders === undefined) delete process.env.ORCA_DSH_PROVIDERS;
    else process.env.ORCA_DSH_PROVIDERS = prevProviders;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function setTestEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function testAcpSlotPrecedence() {
  const keys = ['ORCA_DSH_SLOT', 'ORCA_DSH_INVOCATION_SLOT', 'KILO_ENABLE_QUESTION_TOOL'];
  const original = keys.map((key) => process.env[key]);
  try {
    for (const [slot, invocation, kiloFlag, expected] of [
      [' Grok ', undefined, 'true', 'grok'],
      [' KILO ', 'grok', undefined, 'kilo'],
      [' Goose ', 'grok', 'true', 'goose'],
      [undefined, ' GroK ', 'false', 'grok'],
      ['unknown', 'grok', 'true', 'grok'],
      ['', 'goose', 'false', 'kilo'],
      [undefined, undefined, 'true', 'kilo'],
      [undefined, 'kilo', undefined, 'goose'],
      [undefined, undefined, undefined, 'goose'],
    ]) {
      [slot, invocation, kiloFlag].forEach((value, index) => setTestEnv(keys[index], value));
      assert.equal(resolveAcpDialect(), expected);
      assert.equal(isGrokDialect(), expected === 'grok');
      assert.equal(isKiloDialect(), expected === 'kilo');
    }
  } finally {
    keys.forEach((key, index) => setTestEnv(key, original[index]));
  }
}

async function testPlanPresetFailuresAndApproval() {
  const session = {};
  let current = 'workspace-write';
  let presets;
  const ctx = { get: () => presets };
  const ctrl = new OrcaAcpModelControl(ctx, session, {}, (v) => v, { kiloMode: true });
  await assert.rejects(ctrl.set('mode', 'plan'), AcpModelConfigError);
  assert.equal(ctrl.currentAcpMode, 'code');

  const attempts = [];
  presets = {
    catalog: () => ({ options: [{ value: 'workspace-write' }] }),
    current: () => current,
    set: (_session, preset) => {
      attempts.push(preset);
      current = preset;
      if (preset === 'read-only') throw new Error('synthetic setter failure');
    },
  };
  await assert.rejects(ctrl.set('mode', 'plan'), /requires the DSH read-only/);
  assert.deepEqual(attempts, []);
  assert.equal(ctrl.currentAcpMode, 'code');
  assert.equal(current, 'workspace-write');

  presets.catalog = () => ({ options: [{ value: 'workspace-write' }, { value: 'read-only' }] });
  await assert.rejects(ctrl.set('mode', 'plan'), AcpModelConfigError);
  assert.deepEqual(attempts, ['read-only', 'workspace-write']);
  assert.equal(ctrl.currentAcpMode, 'code');
  assert.equal(current, 'workspace-write');

  let presetReads = 0;
  for (const preset of ['read-only', 'workspace-write', 'danger-full-access', 'auto']) {
    const getPreset = () => { presetReads++; return preset; };
    assert.equal(shouldAutoApproveAcpPermission('plan', getPreset), false);
    assert.equal(shouldAutoApproveAcpPermission('auto', getPreset), true);
    assert.equal(shouldAutoApproveAcpPermission('code', getPreset), ['danger-full-access', 'auto'].includes(preset));
  }
  assert.equal(presetReads, 4, 'plan and auto must not query a preset');
}

function testStructuralPatchDocuments() {
  const patch = [
    '---',
    'unrelated:',
    '  id: unrelated',
    '  note: >-',
    '    id: llm-pi-ai',
    '    models: [{id: fake, name: SYNTHETIC_BLOCK_MARKER}]',
    '--- {"llm-pi-ai": {"config": {"providers": [',
    '  {id: custom, name: "Model#Host", baseURL: "https://example.invalid/private", # comment',
    '   reasoning: low, models: [',
    "     {id: demo, name: 'O''Brien #1', description: 'A, B: C',",
    '      defaultEffort: high, reasoningEfforts: {"low": low, "high": high}}',
    '   ]}',
    ']}}}',
  ].join('\n');
  assert.deepEqual(parsePatchProviders(patch), [{
    id: 'custom',
    label: 'Model#Host',
    baseHost: 'example.invalid',
    models: [{
      id: 'demo', name: "O'Brien #1", description: 'A, B: C', efforts: ['low', 'high'], defaultEffort: 'high',
    }],
  }]);

  const blockPatch = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      custom:',
    '        models:',
    '        - id: strip',
    '          description: |-',
    '            literal # text',
    '',
    '        - id: clip',
    '          description: |',
    '            next line',
    '',
    '        - id: keep',
    '          description: |2+',
    '            keep line',
    '',
    '        - id: following',
  ].join('\n');
  assert.deepEqual(parsePatchProviders(blockPatch)[0].models.map((model) => model.description), [
    'literal # text', 'next line\n', 'keep line\n\n', undefined,
  ]);
  assert.deepEqual(parsePatchProviders('id: earlier\nllm-pi-ai: {providers: {decoy: {}}}'), []);
}

function spawnMockAcpPeer(fault) {
  const peer = `
    import { createInterface } from 'node:readline';
    const fault = process.argv[1];
    const input = createInterface({ input: process.stdin });
    input.on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      const reply = (body) => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
      if (method === 'session/new') reply({ result: { sessionId: 's1' } });
      if (method === 'session/list') {
        if (fault === 'exit') process.exit(7);
        console.error('received list request');
        console.log('synthetic non-JSON stdout');
      }
      if (method === 'session/delete') {
        console.error('delete ' + params.sessionId);
        if (fault === 'refuse') reply({ error: { code: -32000, message: 'synthetic deletion refusal' } });
        else reply({ result: {} });
      }
    });
    input.on('close', () => console.error('stdin closed'));
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', peer, fault], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function testAcpMalformedStdoutCleanup() {
  const proc = spawnMockAcpPeer('malformed');
  await assert.rejects(withAcpTestClient(proc, async (client, { newSession }) => {
    assert.equal((await newSession({})).sessionId, 's1');
    await assert.rejects(client.request('session/list'), /Malformed ACP stdout message/);
    await client.request('session/list');
  }), (error) => {
    assert.match(error.message, /Malformed ACP stdout message/);
    assert.equal(error.stderrText, 'received list request\ndelete s1\nstdin closed\n');
    return true;
  });
  assert.equal(proc.exitCode, 0);
}

async function testAcpDeletionRefusal() {
  for (const explicitDelete of [false, true]) {
    const proc = spawnMockAcpPeer('refuse');
    await assert.rejects(withAcpTestClient(proc, async (_client, { newSession, deleteSession }) => {
      const session = await newSession({});
      if (explicitDelete) await deleteSession(session.sessionId);
    }), (error) => {
      assert.match(error.message, /session\/delete failed for s1: JSON-RPC error -32000: synthetic deletion refusal/);
      assert.equal(error.stderrText, 'delete s1\nstdin closed\n');
      return true;
    });
    assert.equal(proc.exitCode, 0);
  }
}

async function testAcpPrematureExit() {
  const proc = spawnMockAcpPeer('exit');
  await assert.rejects(withAcpTestClient(proc, (client) => client.request('session/list')), /ACP child exited early.*code=7/);
  assert.equal(proc.exitCode, 7);
}

async function testAcpSpawnError() {
  const proc = spawn(process.execPath, ['--version'], {
    cwd: fileURLToPath(import.meta.url), // An existing file, which cannot serve as a cwd.
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await assert.rejects(withAcpTestClient(proc, (client) => client.request('initialize')), /spawn.*(?:ENOTDIR|ENOENT)/);
}

function createAppReadyStub(initiallyReady = false, throwOnCancel = false) {
  let ready = initiallyReady;
  let listener;
  let cancellations = 0;
  const service = {
    onReady(callback) {
      if (ready) callback();
      else listener = callback;
      return () => {
        cancellations++;
        listener = undefined;
        if (throwOnCancel) throw new Error('synthetic cancellation failure');
      };
    },
  };
  return {
    ctx: { get: (key) => key === 'appReady' ? service : undefined },
    get cancellationCount() { return cancellations; },
    commit() {
      ready = true;
      const callback = listener;
      listener = undefined;
      callback?.();
    },
  };
}

async function testMissingAppReady() {
  for (const ctx of [undefined, {}, { get: () => undefined }]) {
    const gate = createStartupReadyGate(ctx);
    assert.equal(gate.isReady, true);
    await gate.wait();
    gate.dispose();
  }
}

async function testAlreadyCommittedAppReady() {
  const app = createAppReadyStub(true);
  const gate = createStartupReadyGate(app.ctx);
  assert.equal(gate.isReady, true);
  await gate.wait();
  gate.dispose();
  assert.equal(app.cancellationCount, 1);
}

async function testPendingAppReady() {
  const app = createAppReadyStub();
  const gate = createStartupReadyGate(app.ctx);
  const { signal } = new AbortController();
  let resolved = false;
  const waiter = gate.wait(signal).then(() => { resolved = true; });
  await Promise.resolve();
  assert.equal(gate.isReady, false);
  assert.equal(resolved, false);
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  app.commit();
  await waiter;
  assert.equal(gate.isReady, true);
  await gate.wait(signal);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
}

async function testStartupAbort() {
  const app = createAppReadyStub();
  const gate = createStartupReadyGate(app.ctx);
  const controller = new AbortController();
  const reason = new Error('synthetic abort');
  const waiter = gate.wait(controller.signal);
  const rejected = assert.rejects(waiter, (error) => error === reason);
  controller.abort(reason);
  await rejected;
  await assert.rejects(gate.wait(controller.signal), (error) => error === reason);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  app.commit();
  await gate.wait();
  await new Promise((resolve) => setImmediate(resolve));
}

async function testStartupDisposal() {
  const app = createAppReadyStub(false, true);
  const gate = createStartupReadyGate(app.ctx);
  const { signal } = new AbortController();
  const error = new Error('synthetic disposal');
  const onDisposedError = () => error;
  const pending = assert.rejects(gate.wait(signal, onDisposedError), (reason) => reason === error);
  const other = assert.rejects(gate.wait(), /the ACP bridge has been disposed/);
  gate.dispose();
  gate.dispose();
  app.commit();
  await Promise.all([pending, other]);
  await assert.rejects(gate.wait(signal, onDisposedError), (reason) => reason === error);
  assert.equal(app.cancellationCount, 1);
  assert.equal(gate.isReady, false);
  assert.equal(getEventListeners(signal, 'abort').length, 0);

  const racingApp = createAppReadyStub();
  const racingGate = createStartupReadyGate(racingApp.ctx);
  const racing = assert.rejects(racingGate.wait(signal, onDisposedError), (reason) => reason === error);
  racingApp.commit();
  racingGate.dispose();
  await racing;
}

const tests = [
  ['launcher --version', testLauncherVersion],
  ['launcher agent stdio defaults and explicit overrides', testGrokLauncherInvocation],
  ['kilo models --verbose CLI discovery', testKiloModelsVerboseCli],
  ['Grok models CLI discovery and launch-slot prefs', testGrokModelsCli],
  ['Grok fallback model state and allow-listed context windows', testGrokCatalogMetadata],
  ['structural YAML documents, flow collections, and model defaults', testStructuralPatchDocuments],
  ['tool classification and ACP updates', testToolClassificationAndUpdates],
  ['assistant streaming deduplication', testAssistantStreamingDedup],
  ['model, reasoning_effort, provider prefixes, and permission mode control', testModelAndModeControl],
  ['kilo dialect model, code/plan modes, and default reasoning_effort', testKiloDialectModelAndModeControl],
  ['Grok model options, session snapshot, and effort selection', testGrokDialectModelControl],
  ['Grok initial preset and approval mode', testGrokInitialPermissionModes],
  ['explicit ACP slot takes precedence over invocation and the inherited Kilo flag', testAcpSlotPrecedence],
  ['plan requires a read-only preset and always defers tool approval', testPlanPresetFailuresAndApproval],
  ['provider visibility filter and cross-provider model switch', testProviderVisibilityFilterAndCrossProviderSwitch],
  ['MCP validation and stopReason mapping', testMcpValidationAndStopReason],
  ['Orca companion plugin manifest JSON', testManifestJsonIntegrity],
  ['ACP malformed stdout still cleans up the tracked session', testAcpMalformedStdoutCleanup],
  ['ACP refused session deletion is reported once and the peer closes', testAcpDeletionRefusal],
  ['ACP premature peer exit rejects a pending request', testAcpPrematureExit],
  ['ACP child spawn failure reaches the test harness', testAcpSpawnError],
  ['startup readiness is immediate without appReady', testMissingAppReady],
  ['already-committed appReady fires synchronously', testAlreadyCommittedAppReady],
  ['startup RPCs wait for appReady to commit', testPendingAppReady],
  ['aborted startup waits detach before a later commit', testStartupAbort],
  ['startup gate disposal cancels registration and rejects pending and future waits', testStartupDisposal],
];

for (const [label, fn] of tests) {
  await fn();
  process.stdout.write(`PASS ${label}\n`);
}
process.stdout.write(`ALL ${tests.length} UNIT TESTS PASSED\n`);
