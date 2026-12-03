import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { turnEndToStopReason } from '../packages/dsh-acp-orca/content.mjs';
import { AcpMcpConfigError, mountAcpMcpServers } from '../packages/dsh-acp-orca/mcp.mjs';
import { OrcaAcpModelControl } from '../packages/dsh-acp-orca/model-control.mjs';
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
  let activeSelection = { provider: 'demo', model: 'fast', reasoningEffort: 'low' };
  let activePreset = 'workspace-write';

  const ctx = {
    logger: { warn: () => {} },
    llm: {
      listProviders: () => [{ id: 'demo', name: 'Demo Provider' }],
      listModels: async () => [
        { id: 'fast', name: 'Fast Model' },
        { id: 'smart', name: 'Smart Model' },
      ],
      resolveCallConfig: async (sel) => ({ ...sel }),
      resolveModelInfo: async () => ({
        reasoning: {
          defaultEffort: 'low',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
        },
      }),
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

  const ctrl = new OrcaAcpModelControl(ctx, {}, modelHandle, (v) => v);
  const initial = await ctrl.options();
  assert.equal(initial.find((o) => o.category === 'mode')?.currentValue, 'smart_approve');

  const afterMode = await ctrl.set('mode', 'auto');
  assert.equal(afterMode.find((o) => o.category === 'mode')?.currentValue, 'auto');
  assert.equal(activePreset, 'danger-full-access');

  const afterModel = await ctrl.set('model', JSON.stringify(['demo', 'smart']));
  assert.equal(afterModel.find((o) => o.category === 'model')?.currentValue, JSON.stringify(['demo', 'smart']));

  const afterEffort = await ctrl.set('reasoning_effort', 'high');
  assert.equal(afterEffort.find((o) => o.category === 'thought_level')?.currentValue, 'high');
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
  ['model, reasoning_effort, and permission mode control', testModelAndModeControl],
  ['MCP validation and stopReason mapping', testMcpValidationAndStopReason],
  ['Orca companion plugin manifest JSON', testManifestJsonIntegrity],
];

for (const [label, fn] of tests) {
  await fn();
  process.stdout.write(`PASS ${label}\n`);
}
process.stdout.write(`ALL ${tests.length} UNIT TESTS PASSED\n`);
