import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { turnEndToStopReason } from '../packages/dsh-acp-orca/content.mjs';
import { AcpMcpConfigError, mountAcpMcpServers } from '../packages/dsh-acp-orca/mcp.mjs';
import { AcpModelConfigError, OrcaAcpModelControl } from '../packages/dsh-acp-orca/model-control.mjs';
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
  process.env.ORCA_DSH_PREFS_PATH = join(tmpDir, 'nonexistent-prefs.json');
  delete process.env.ORCA_DSH_PROVIDERS;

  try {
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
  const prefsFile = join(tmpDir, 'orca-bridge-prefs.json');
  writeFileSync(
    prefsFile,
    JSON.stringify({ version: 1, visibleProviders: ['cpa'], defaultSelection: null }),
    'utf8',
  );
  process.env.ORCA_DSH_PREFS_PATH = prefsFile;
  delete process.env.ORCA_DSH_PROVIDERS;

  try {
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

const tests = [
  ['launcher --version', testLauncherVersion],
  ['tool classification and ACP updates', testToolClassificationAndUpdates],
  ['assistant streaming deduplication', testAssistantStreamingDedup],
  ['model, reasoning_effort, provider prefixes, and permission mode control', testModelAndModeControl],
  ['provider visibility filter and cross-provider model switch', testProviderVisibilityFilterAndCrossProviderSwitch],
  ['MCP validation and stopReason mapping', testMcpValidationAndStopReason],
  ['Orca companion plugin manifest JSON', testManifestJsonIntegrity],
];

for (const [label, fn] of tests) {
  await fn();
  process.stdout.write(`PASS ${label}\n`);
}
process.stdout.write(`ALL ${tests.length} UNIT TESTS PASSED\n`);
