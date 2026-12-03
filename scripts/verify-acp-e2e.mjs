import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { pickActiveProfileName } from '../packages/dsh-acp-orca/catalog.mjs';
import { resolveDshHomeDir } from '../packages/dsh-acp-orca/prefs.mjs';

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

function testModelsVerbose(childEnv) {
  const startedAt = Date.now();
  const out = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/c', cmdPath, 'models', '--verbose'], {
        encoding: 'utf8',
        env: childEnv,
        timeout: 5000,
      })
    : execFileSync(cmdPath, ['models', '--verbose'], {
        encoding: 'utf8',
        env: childEnv,
        timeout: 5000,
      });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 5000, `models --verbose took too long: ${elapsedMs}ms`);
  assert.ok(!/apiKey\b|sk-[A-Za-z0-9]{12,}/i.test(out), 'models --verbose output must never contain secret keys');

  const lines = out.split(/\r?\n/);
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].trim();
    const slash = id.indexOf('/');
    if (!(slash > 0 && slash < id.length - 1 && !/\s/.test(id) && !id.startsWith('{'))) continue;
    let meta;
    if (lines[i + 1]?.startsWith('{')) {
      const start = i + 1;
      let end = start;
      while (end < lines.length && lines[end].trimEnd() !== '}') end++;
      i = end;
      meta = JSON.parse(lines.slice(start, end + 1).join('\n'));
    }
    parsed.push({ id, meta });
  }
  assert.ok(parsed.some((m) => m.id.startsWith('cpa/') && m.meta?.variants), 'must parse cpa/ models with variants');
  log(`PASS models --verbose => ${parsed.length} models in ${elapsedMs}ms`);
}


export class AcpTestClient {
  #proc;
  #nextId = 1;
  #pending = new Map();
  #notifications = [];
  #buffer = '';
  #stderrChunks = [];
  #exitPromise;
  #fatalError;
  #transportError;
  #closing = false;

  constructor(proc) {
    this.#proc = proc;
    const transportFailed = (error) => {
      this.#transportError ??= error;
      this.#fail(error);
    };
    this.#exitPromise = new Promise((resolveExit) => {
      proc.once('exit', (code, signal) => {
        if (!this.#closing) {
          transportFailed(new Error('ACP child exited early (code=' + code + ', signal=' + signal + ')'));
        }
      });
      proc.once('close', (code, signal) => resolveExit({ code, signal }));
    });
    proc.on('error', transportFailed);
    proc.stdin.on('error', transportFailed);
    proc.stdout.on('error', transportFailed);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    proc.stdout.once('end', () => {
      if (this.#buffer.trim()) this.#fail(new Error('Incomplete ACP stdout line at EOF'));
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      this.#stderrChunks.push(chunk);
      if (process.env.ORCA_DSH_ACP_DEBUG === '1') {
        process.stderr.write('[child-stderr] ' + chunk);
      }
    });
  }

  get failure() {
    return this.#fatalError;
  }

  get stderrText() {
    return this.#stderrChunks.join('');
  }

  #fail(error) {
    this.#fatalError ??= error;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#pending.clear();
  }

  #onStdout(chunk) {
    this.#buffer += chunk;
    let newline;
    while ((newline = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        this.#onMessage(JSON.parse(line));
      } catch (error) {
        this.#fail(new Error('Malformed ACP stdout message', { cause: error instanceof SyntaxError ? undefined : error }));
      }
    }
  }

  #onMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0') throw new Error('Expected an ACP JSON-RPC message');
    if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
      if ('error' in msg && (!msg.error || typeof msg.error.message !== 'string')) {
        throw new Error('Invalid ACP error response');
      }
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const error = new Error('JSON-RPC error ' + msg.error.code + ': ' + msg.error.message);
        error.rpcError = msg.error;
        entry.reject(error);
      } else {
        entry.resolve(msg.result);
      }
    } else if (typeof msg.method !== 'string') {
      throw new Error('Expected an ACP request, notification or response');
    } else if (!this.#fatalError) {
      if (msg.id === undefined) this.#notifications.push(msg);
      else if (msg.method === 'session/request_permission') {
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
          error: { code: -32601, message: 'Test client does not handle ' + msg.method },
        });
      }
    }
  }

  #write(payload) {
    if (this.#transportError) throw this.#transportError;
    if (!this.#proc.stdin.writable) throw new Error('ACP child stdin is closed');
    this.#proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  #send(payload) {
    if (this.#fatalError) throw this.#fatalError;
    this.#write(payload);
  }

  request(method, params = {}, timeoutMs = 45000) {
    return this.#request(method, params, timeoutMs, false);
  }

  deleteSessionDuringCleanup(sessionId) {
    // A malformed line poisons normal RPCs. If the transport is still live,
    // valid replies can be framed independently for cleanup-only deletions.
    return this.#request('session/delete', { sessionId }, 5000, true);
  }

  #request(method, params, timeoutMs, cleanup) {
    const id = this.#nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error('Timeout waiting for ' + method + ' after ' + timeoutMs + 'ms'));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        const payload = { jsonrpc: '2.0', id, method, params };
        if (cleanup) this.#write(payload);
        else this.#send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectReq(error);
      }
    });
  }

  drainNotifications() {
    const items = this.#notifications;
    this.#notifications = [];
    return items;
  }

  async closeAndWaitExit(timeoutMs = 8000) {
    this.#closing = true;
    this.#proc.stdin.end();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.#proc.kill();
      this.#proc.stdout.destroy();
      this.#proc.stderr.destroy();
    }, timeoutMs);
    try {
      const result = await this.#exitPromise;
      if (timedOut) throw new Error('ACP child timed out during shutdown');
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function withAcpTestClient(proc, exercise) {
  const client = new AcpTestClient(proc);
  const tracked = new Set();
  const failures = [];

  async function newSession(params) {
    const session = await client.request('session/new', params, 30000);
    assert.ok(session?.sessionId, 'session/new must return sessionId');
    tracked.add(session.sessionId);
    return session;
  }

  async function deleteSession(sessionId, cleanup = false) {
    try {
      if (cleanup) await client.deleteSessionDuringCleanup(sessionId);
      else await client.request('session/delete', { sessionId }, 5000);
    } catch (error) {
      // A fatal stdout line can interrupt an in-flight deletion. Keep its
      // session tracked for cleanup unless the peer explicitly refused it.
      if (cleanup || error.rpcError || !client.failure) tracked.delete(sessionId);
      throw new Error('session/delete failed for ' + sessionId + ': ' + error.message, { cause: error });
    }
    tracked.delete(sessionId);
  }

  try {
    await exercise(client, { newSession, deleteSession });
  } catch (error) {
    failures.push(error);
  } finally {
    for (const sessionId of tracked) {
      try {
        await deleteSession(sessionId, true);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      const exit = await client.closeAndWaitExit(failures.length || client.failure ? 2000 : 8000);
      assert.equal(exit.code, 0, 'expected clean exit code 0, got code=' + exit.code + ' signal=' + exit.signal);
    } catch (error) {
      failures.push(error);
    }
  }

  if (client.failure && !failures.includes(client.failure)) failures.unshift(client.failure);
  if (failures.length) {
    const failure = new AggregateError(failures, failures.map((error) => error.message).join('\n'));
    failure.stderrText = client.stderrText;
    throw failure;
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

function isolatedEnvironment(tmpDir) {
  const sourceHome = resolveDshHomeDir();
  const profile = pickActiveProfileName(sourceHome);
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error('Invalid DSH profile name for E2E');
  const sourceProfile = join(sourceHome, 'profiles', profile);
  const dshHome = join(tmpDir, 'dsh-home');
  const profileDir = join(dshHome, 'profiles', profile);
  if (!existsSync(join(sourceProfile, 'package.json'))) {
    throw new Error('E2E requires an installed DSH profile with a configured CPA provider');
  }
  mkdirSync(profileDir, { recursive: true });
  for (const name of ['package.json', 'cordis.patch.yml']) {
    const source = join(sourceProfile, name);
    if (existsSync(source)) copyFileSync(source, join(profileDir, name));
  }
  // Resolve installed plugins from the existing dependency tree. Profile and
  // session state are written only beneath the temporary DSH home.
  const sourceModules = join(sourceProfile, 'node_modules');
  if (existsSync(sourceModules)) {
    symlinkSync(sourceModules, join(profileDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  }

  // The live CPA check uses the configured credentials. Copy the store only
  // into this run's temporary DSH home and remove it with the rest of the state.
  const credentialStore = join(sourceHome, '.credentials.yaml');
  if (existsSync(credentialStore)) copyFileSync(credentialStore, join(dshHome, '.credentials.yaml'));
  const scratch = join(tmpDir, 'scratch');
  mkdirSync(scratch);
  const env = {
    ...process.env,
    HOME: tmpDir,
    USERPROFILE: tmpDir,
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: join(tmpDir, 'agents-home'),
    DSH_TELEMETRY_DISABLED: '1',
    ORCA_DSH_PROFILE: profile,
    ORCA_DSH_PREFS_PATH: join(tmpDir, 'orca-bridge-prefs.json'),
    ORCA_DSH_SLOT: 'goose',
  };
  delete env.ORCA_DSH_PROVIDERS;
  delete env.KILO_ENABLE_QUESTION_TOOL;
  return env;
}

async function verifySessionLifecycle(client, { newSession, deleteSession }) {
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
  const s1 = await newSession({
    cwd: projectRoot,
    mcpServers: [],
  });
  const modelOpt = findConfigOption(s1.configOptions, (o) => o.category === 'model');
  const modeOpt = findConfigOption(s1.configOptions, (o) => o.category === 'mode');
  assert.ok(modelOpt, 'configOptions must include model');
  assert.ok(modeOpt, 'configOptions must include mode');
  const flatModels = flattenGroupOptions(modelOpt);
  assert.ok(flatModels.length > 0, 'model catalog must be non-empty');
  assert.ok(flatModels.some((m) => m.group === 'cpa'), 'ACP catalog is missing the configured CPA models');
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
  await deleteSession(s1.sessionId);

  // 7. session/new + session/delete (model catalog probe flow)
  const probe = await newSession({
    cwd: projectRoot,
    mcpServers: [],
  });
  await deleteSession(probe.sessionId);
  const listed = await client.request('session/list', { cwd: projectRoot });
  const probeStillListed = (listed.sessions ?? []).some((s) => s.sessionId === probe.sessionId);
  assert.equal(probeStillListed, false, 'deleted probe session must not appear in session/list');
  log(`PASS session/delete => probe ${probe.sessionId} removed cleanly`);

}

async function main() {
  let tmpDir;
  try {
    testVersion();
    tmpDir = mkdtempSync(join(tmpdir(), 'orca-dsh-e2e-'));
    const childEnv = isolatedEnvironment(tmpDir);
    testModelsVerbose(childEnv);
    const proc = spawn(process.execPath, [join(projectRoot, 'bin', 'orca-dsh-acp.mjs'), 'acp'], {
      cwd: projectRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await withAcpTestClient(proc, verifySessionLifecycle);
    log('PASS clean shutdown on stdin EOF (exit 0)');
    log('ALL E2E CHECKS PASSED');
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  try {
    await main();
  } catch (error) {
    process.stderr.write('\n[verify-acp] FAILED: ' + (error.stack ?? error.message) + '\n');
    if (error.stderrText) process.stderr.write('[verify-acp] Child stderr:\n' + error.stderrText.slice(-3000) + '\n');
    process.exitCode = 1;
  }
}
