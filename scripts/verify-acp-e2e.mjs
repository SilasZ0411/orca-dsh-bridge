import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');
const cmdPath = process.platform === 'win32'
  ? join(projectRoot, 'bin', 'orca-dsh-acp.cmd')
  : join(projectRoot, 'bin', 'orca-dsh-acp.mjs');

function log(msg) {
  process.stdout.write(`[verify-acp] ${msg}\n`);
}

function testVersion() {
  const out = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/c', cmdPath, '--version'], { encoding: 'utf8', timeout: 10000 }).trim()
    : execFileSync(cmdPath, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
  assert.equal(out, '1.42.0', `Expected --version 1.42.0, got ${JSON.stringify(out)}`);
  log(`PASS --version => ${out}`);
}

class AcpTestClient {
  #proc;
  #nextId = 1;
  #pending = new Map();
  #notifications = [];
  #buffer = '';
  #stderrChunks = [];
  #exitPromise;

  constructor(proc) {
    this.#proc = proc;
    this.#exitPromise = new Promise((res) => {
      proc.once('exit', (code, signal) => res({ code, signal }));
    });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      this.#stderrChunks.push(chunk);
      if (process.env.ORCA_DSH_ACP_DEBUG === '1') {
        process.stderr.write(`[child-stderr] ${chunk}`);
      }
    });
  }

  get stderrText() {
    return this.#stderrChunks.join('');
  }

  #onStdout(chunk) {
    this.#buffer += chunk;
    while (true) {
      const nl = this.#buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.#buffer.slice(0, nl).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (error) {
        throw new Error(`Non-JSON line leaked to stdout: ${JSON.stringify(line)} (${error.message})`);
      }

      if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const err = new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
            err.rpcError = msg.error;
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.id !== undefined && msg.method) {
        // Auto-answer server-initiated permission requests in E2E if any appear
        if (msg.method === 'session/request_permission') {
          const allow = msg.params?.options?.find((o) => o.kind === 'allow_once') ?? msg.params?.options?.[0];
          this.#send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              outcome: allow
                ? { outcome: 'selected', optionId: allow.optionId }
                : { outcome: 'cancelled' },
            },
          });
        } else {
          this.#send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Test client does not handle ${msg.method}` },
          });
        }
      } else if (msg.method) {
        this.#notifications.push(msg);
      }
    }
  }

  #send(payload) {
    this.#proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params = {}, timeoutMs = 45000) {
    const id = this.#nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error(`Timeout waiting for ${method} after ${timeoutMs}ms\nStderr tail:\n${this.stderrText.slice(-2000)}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  drainNotifications() {
    const items = this.#notifications;
    this.#notifications = [];
    return items;
  }

  async closeAndWaitExit(timeoutMs = 8000) {
    this.#proc.stdin.end();
    const timer = setTimeout(() => {
      this.#proc.kill();
    }, timeoutMs);
    const result = await this.#exitPromise;
    clearTimeout(timer);
    return result;
  }
}

function findConfigOption(options, predicate) {
  return (options ?? []).find(predicate);
}

function flattenGroupOptions(opt) {
  const flat = [];
  for (const entry of opt?.options ?? []) {
    if (Array.isArray(entry.options)) {
      flat.push(...entry.options.map((sub) => ({ ...sub, group: entry.group })));
    } else {
      flat.push(entry);
    }
  }
  return flat;
}

async function main() {
  testVersion();

  const tmpPrefsDir = mkdtempSync(join(tmpdir(), 'orca-dsh-e2e-'));
  const isolatedPrefsPath = join(tmpPrefsDir, 'orca-bridge-prefs.json');
  const childEnv = {
    ...process.env,
    ORCA_DSH_PREFS_PATH: isolatedPrefsPath,
  };
  delete childEnv.ORCA_DSH_PROVIDERS;

  const proc = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', cmdPath, 'acp'], {
        cwd: projectRoot,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    : spawn(cmdPath, ['acp'], {
        cwd: projectRoot,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

  const client = new AcpTestClient(proc);

  try {
    // 1. initialize
    const init = await client.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'orca-dsh-e2e', version: '0.1.0' },
      clientCapabilities: {},
    }, 60000);
    assert.equal(init.agentCapabilities?.loadSession, true, 'loadSession capability must be true');
    assert.ok(init.agentCapabilities?.sessionCapabilities?.delete, 'sessionCapabilities.delete must be present');
    log(`PASS initialize => agent=${init.agentInfo?.name} protocol=${init.protocolVersion}`);

    // 2. session/new
    const s1 = await client.request('session/new', {
      cwd: projectRoot,
      mcpServers: [],
    }, 30000);
    assert.ok(s1.sessionId, 'session/new must return sessionId');
    const modelOpt = findConfigOption(s1.configOptions, (o) => o.category === 'model');
    const modeOpt = findConfigOption(s1.configOptions, (o) => o.category === 'mode');
    assert.ok(modelOpt, 'configOptions must include model');
    assert.ok(modeOpt, 'configOptions must include mode');
    const flatModels = flattenGroupOptions(modelOpt);
    assert.ok(flatModels.length > 0, 'model catalog must be non-empty');
    assert.ok(
      flatModels.some((m) => m.group === 'cpa' && m.name.startsWith('[CPA] ')),
      'CPA models must carry [CPA] provider prefix',
    );
    log(`PASS session/new => id=${s1.sessionId}, models=${flatModels.length}, currentModel=${modelOpt.currentValue}, currentMode=${modeOpt.currentValue}`);

    // 3. session/set_config_option (mode, model -> config_option_update, non-empty reasoning_effort low -> high)
    const modeRes = await client.request('session/set_config_option', {
      sessionId: s1.sessionId,
      configId: modeOpt.id,
      value: 'auto',
    });
    const updatedMode = findConfigOption(modeRes.configOptions, (o) => o.category === 'mode');
    assert.equal(updatedMode?.currentValue, 'auto', 'mode must update to auto');

    const preferredModel =
      flatModels.find((m) => m.value === JSON.stringify(['cpa', 'deepseek-v4.1-flash'])) ??
      flatModels.find((m) => m.group === 'cpa') ??
      flatModels[0];
    client.drainNotifications();
    const modelRes = await client.request('session/set_config_option', {
      sessionId: s1.sessionId,
      configId: modelOpt.id,
      value: preferredModel.value,
    });
    const updatedModelOpt = findConfigOption(modelRes.configOptions, (o) => o.category === 'model');
    assert.equal(updatedModelOpt?.currentValue, preferredModel.value, 'model must update');
    const configNotifs = client
      .drainNotifications()
      .map((n) => n.params?.update)
      .filter((u) => u?.sessionUpdate === 'config_option_update');
    assert.ok(configNotifs.length >= 1, 'set_config_option must emit session/update config_option_update');

    const effortOpt = findConfigOption(modelRes.configOptions, (o) => o.category === 'thought_level');
    if (effortOpt) {
      assert.ok(
        (effortOpt.options ?? []).every((o) => typeof o.value === 'string' && o.value.length > 0),
        'reasoning_effort options must never contain empty string values',
      );
      assert.ok(
        typeof effortOpt.currentValue === 'string' && effortOpt.currentValue.length > 0,
        'reasoning_effort currentValue must be non-empty',
      );
      if (effortOpt.options?.some((o) => o.value === 'low')) {
        const lowRes = await client.request('session/set_config_option', {
          sessionId: s1.sessionId,
          configId: effortOpt.id,
          value: 'low',
        });
        assert.equal(
          findConfigOption(lowRes.configOptions, (o) => o.category === 'thought_level')?.currentValue,
          'low',
          'reasoning_effort must update to low',
        );
      }
      if (effortOpt.options?.some((o) => o.value === 'high')) {
        const effortRes = await client.request('session/set_config_option', {
          sessionId: s1.sessionId,
          configId: effortOpt.id,
          value: 'high',
        });
        assert.equal(
          findConfigOption(effortRes.configOptions, (o) => o.category === 'thought_level')?.currentValue,
          'high',
          'reasoning_effort must update back to high',
        );
      }
    }
    log(`PASS set_config_option => mode=auto, model=${preferredModel.value}, effort=${effortOpt?.currentValue ?? 'n/a'}`);

    // 4. session/prompt (live streaming check without duplicate emission)
    client.drainNotifications();
    const prompt1 = await client.request('session/prompt', {
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: '请只回复两个字：收到' }],
    }, 60000);
    assert.equal(prompt1.stopReason, 'end_turn');
    const notifs1 = client.drainNotifications().map((n) => n.params?.update).filter(Boolean);
    const msgChunks1 = notifs1.filter((u) => u.sessionUpdate === 'agent_message_chunk');
    const text1 = msgChunks1.map((u) => u.content?.text ?? '').join('');
    assert.ok(msgChunks1.length >= 1, 'must receive agent_message_chunk');
    assert.ok(text1.includes('收到'), `expected reply to contain 收到, got ${JSON.stringify(text1)}`);
    assert.ok(!/收到\s*收到/.test(text1), `duplicate text detected in streamed output: ${JSON.stringify(text1)}`);
    log(`PASS prompt#1 streaming (${msgChunks1.length} chunks) => ${JSON.stringify(text1)}`);

    // 5. session/prompt triggering workspace tool call (kind + _meta.goose.toolCall.toolName)
    client.drainNotifications();
    const prompt2 = await client.request('session/prompt', {
      sessionId: s1.sessionId,
      prompt: [{ type: 'text', text: '请调用你的文件读取工具读取当前工作区根目录的 package.json 中的 name 字段，然后只回复该 name 值。' }],
    }, 90000);
    assert.equal(prompt2.stopReason, 'end_turn');
    const notifs2 = client.drainNotifications().map((n) => n.params?.update).filter(Boolean);
    const toolCalls = notifs2.filter((u) => u.sessionUpdate === 'tool_call');
    const toolUpdates = notifs2.filter((u) => u.sessionUpdate === 'tool_call_update');
    const text2 = notifs2
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content?.text ?? '')
      .join('');
    assert.ok(toolCalls.length >= 1, `expected at least one tool_call, got 0. Text=${JSON.stringify(text2)}`);
    assert.ok(toolCalls.every((tc) => Boolean(tc._meta?.goose?.toolCall?.toolName)), 'tool_call missing _meta.goose.toolCall.toolName');
    assert.ok(toolCalls.some((tc) => tc.kind !== 'other'), `expected classified tool kind, got ${toolCalls.map((t) => t.kind)}`);
    assert.ok(toolUpdates.some((tu) => tu.status === 'completed'), 'expected completed tool_call_update');
    assert.ok(text2.includes('orca-dsh-bridge'), `expected reply to include orca-dsh-bridge, got ${JSON.stringify(text2)}`);
    log(`PASS prompt#2 tool call (${toolCalls.map((t) => `${t._meta.goose.toolCall.toolName}:${t.kind}`).join(', ')}) => ${JSON.stringify(text2)}`);

    // 6. session/close + session/load history replay
    await client.request('session/close', { sessionId: s1.sessionId });
    client.drainNotifications();
    const loaded = await client.request('session/load', {
      sessionId: s1.sessionId,
      cwd: projectRoot,
      mcpServers: [],
    }, 30000);
    assert.ok(Array.isArray(loaded.configOptions), 'session/load must return configOptions');
    const replayNotifs = client.drainNotifications().map((n) => n.params?.update).filter(Boolean);
    const replayedUsers = replayNotifs.filter((u) => u.sessionUpdate === 'user_message_chunk');
    const replayedAssistant = replayNotifs.filter((u) => u.sessionUpdate === 'agent_message_chunk');
    assert.ok(replayedUsers.length >= 2, `expected >= 2 replayed user chunks, got ${replayedUsers.length}`);
    assert.ok(replayedAssistant.length >= 2, `expected >= 2 replayed assistant chunks, got ${replayedAssistant.length}`);
    log(`PASS session/load replay (${replayedUsers.length} user, ${replayedAssistant.length} assistant chunks)`);
    await client.request('session/close', { sessionId: s1.sessionId });
    await client.request('session/delete', { sessionId: s1.sessionId });

    // 7. session/new + session/delete (model catalog probe flow)
    const probe = await client.request('session/new', {
      cwd: projectRoot,
      mcpServers: [],
    }, 30000);
    await client.request('session/delete', { sessionId: probe.sessionId });
    const listed = await client.request('session/list', { cwd: projectRoot });
    const probeStillListed = (listed.sessions ?? []).some((s) => s.sessionId === probe.sessionId);
    assert.equal(probeStillListed, false, 'deleted probe session must not appear in session/list');
    log(`PASS session/delete => probe ${probe.sessionId} removed cleanly`);

    // 8. clean exit on stdin EOF
    const exit = await client.closeAndWaitExit(8000);
    assert.equal(exit.code, 0, `expected clean exit code 0, got code=${exit.code} signal=${exit.signal}`);
    log('PASS clean shutdown on stdin EOF (exit 0)');
    log('ALL E2E CHECKS PASSED');
  } catch (error) {
    process.stderr.write(`\n[verify-acp] FAILED: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    if (client.stderrText) {
      process.stderr.write(`[verify-acp] Child stderr:\n${client.stderrText.slice(-3000)}\n`);
    }
    try {
      await client.closeAndWaitExit(2000);
    } catch {
      proc.kill();
    }
    rmSync(tmpPrefsDir, { recursive: true, force: true });
    process.exit(1);
  } finally {
    rmSync(tmpPrefsDir, { recursive: true, force: true });
  }
}

await main();
