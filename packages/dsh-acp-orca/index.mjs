import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { buildGrokModelStateFromCatalog, loadProfileModelCatalog } from './catalog.mjs';
import { supportsAcpImagePrompts } from './content.mjs';
import { loadDshDeps } from './dsh-deps.mjs';
import { AcpMcpConfigError } from './mcp.mjs';
import { AcpModelConfigError, buildGrokModelState, shouldAutoApproveAcpPermission } from './model-control.mjs';
import { isGrokDialect, readBridgePrefs, resolveBridgePrefsPath } from './prefs.mjs';
import { createStartupReadyGate } from './readiness.mjs';
import { OrcaAcpSession } from './session.mjs';

const ACP_STDOUT_SYMBOL = Symbol.for('orca.dsh.acp.stdout');
const DEFAULT_SESSION_LIST_PAGE_SIZE = 100;

const deps = await loadDshDeps();

export const name = 'orca-acp';
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions'];

function resolveAgentOptions(ctx) {
  const defaults = ctx.get('agentDefaultModel');
  if (defaults) {
    return {
      get provider() {
        return defaults.currentSelection().provider;
      },
      get model() {
        return defaults.currentSelection().model;
      },
      get reasoningEffort() {
        return defaults.currentSelection().reasoningEffort;
      },
    };
  }
  return {};
}

async function resolveDefaultRouteForInit(ctx) {
  const defaults = ctx.get('agentDefaultModel');
  if (defaults) {
    try {
      return defaults.currentSelection();
    } catch {
      // Ignore unconfigured defaults
    }
  }
  try {
    for (const provider of ctx.llm.listProviders()) {
      const models = await ctx.llm.listModels(provider.id);
      if (models.length > 0) {
        return { provider: provider.id, model: models[0].id };
      }
    }
  } catch {
    // Ignore catalog probe error during initialize
  }
  return {};
}

async function resolvePreferredSelection(ctx, deps, signal) {
  const preferred = readBridgePrefs().defaultSelection;
  if (preferred) {
    try {
      const candidate = {
        provider: preferred.provider,
        model: preferred.model,
        ...(preferred.reasoningEffort
          ? { reasoningEffort: deps.dshLlm.ReasoningEffortId(preferred.reasoningEffort) }
          : {}),
      };
      const resolved = await ctx.llm.resolveCallConfig(candidate, signal);
      return {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
      };
    } catch (error) {
      ctx.logger.warn(
        `orca-acp: ignoring invalid saved defaultSelection (${preferred.provider}/${preferred.model}): ${String(error)}`,
      );
    }
  }
  const agentOpts = resolveAgentOptions(ctx);
  if (agentOpts.provider && agentOpts.model) {
    return agentOpts;
  }
  return resolveDefaultRouteForInit(ctx);
}

function validateWorkspaceParams(params, RequestError) {
  if (!isAbsolute(params.cwd)) {
    throw RequestError.invalidParams(undefined, `cwd must be an absolute path: ${params.cwd}`);
  }
  if (
    params.additionalDirectories !== undefined &&
    params.additionalDirectories !== null &&
    params.additionalDirectories.length > 0
  ) {
    throw RequestError.invalidParams(undefined, 'additionalDirectories is not supported');
  }
}

async function sameDirectory(left, right) {
  if (left === undefined) return false;
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)]);
    return realLeft === realRight;
  } catch {
    return resolve(left) === resolve(right);
  }
}

function compareSessionIds(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function decodeSessionListCursor(value) {
  if (value === undefined || value === null) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('session/list cursor is invalid');
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const createdAt = Array.isArray(decoded) ? decoded[0] : undefined;
    const sessionId = Array.isArray(decoded) ? decoded[1] : undefined;
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      typeof createdAt !== 'number' ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      typeof sessionId !== 'string' ||
      sessionId.length === 0
    ) {
      throw new Error('invalid cursor fields');
    }
    const canonical = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    if (canonical !== value) throw new Error('non-canonical cursor');
    return { createdAt, sessionId };
  } catch {
    throw new Error('session/list cursor is invalid');
  }
}

function encodeSessionListCursor(entry) {
  return Buffer.from(JSON.stringify([entry.createdAt, entry.sessionId]), 'utf8').toString('base64url');
}

function isAfterSessionListCursor(entry, cursor) {
  return (
    entry.createdAt < cursor.createdAt ||
    (entry.createdAt === cursor.createdAt && compareSessionIds(entry.sessionId, cursor.sessionId) > 0)
  );
}

export function apply(ctx) {
  const {
    acpSdk: { agent: createAcpAgentApp, methods, ndJsonStream, PROTOCOL_VERSION, RequestError },
    dshBrand: { brandString },
    dshLlm: { errorChain },
  } = deps;

  const persistence = ctx.sessionPersistence;
  const logger = ctx.logger;
  const sessions = new Map();
  const activating = new Set();
  let closed = false;
  let imagePromptEnabled = false;
  // Keep apply synchronous so DSH can finish boot and commit appReady.
  const readyGate = createStartupReadyGate(ctx);
  const waitUntilReady = (signal) =>
    readyGate.wait(signal, () => RequestError.internalError(undefined, 'the ACP bridge has been disposed'));

  const ownedRecord = (agent) => {
    const record = sessions.get(agent.session.id);
    return record?.owns(agent) === true ? record : undefined;
  };

  const assertOpen = () => {
    if (closed) throw RequestError.internalError(undefined, 'the ACP bridge has been disposed');
  };

  const requireSession = (sessionId) => {
    const record = sessions.get(sessionId);
    if (record === undefined) throw RequestError.invalidParams(undefined, `unknown session: ${sessionId}`);
    return record;
  };

  const notify = async (notification) => {
    try {
      await conn.notify(methods.client.session.update, notification);
    } catch (error) {
      logger.warn(`orca-acp: session/update failed: ${String(error)}`);
    }
  };

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    ownedRecord(agent)?.onAssistantStream(frame);
  });

  ctx.on('session/event', (session, event) => {
    const record = sessions.get(session.header.id);
    if (record?.ownsSession(session) === true) {
      record.onSessionEvent(session, event);
    }
  });

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    ownedRecord(agent)?.onInboxClaimed(message, turn);
  });

  ctx.on('agent/error', ({ agent, error }) => {
    ownedRecord(agent)?.onAgentError(error);
  });

  ctx.on('agent/status', ({ agent, status }) => {
    ownedRecord(agent)?.onAgentStatus(status);
  });

  ctx.on('llm/adapters-updated', () => {
    for (const record of sessions.values()) {
      record.topologyChanged();
    }
  });

  ctx.on('approval/request', (request, next) => {
    const record = ownedRecord(request.agent);
    if (record === undefined || request.callId === undefined) return next();
    if (shouldAutoApproveAcpPermission(
      record.currentAcpMode,
      () => ctx.get('permissionPresets')?.current(record.agent.session),
    )) {
      return Promise.resolve('allowed-once');
    }
    const callId = request.callId;
    return record
      .drainUpdates()
      .then(() =>
        conn.request(methods.client.session.requestPermission, {
          sessionId: record.agent.session.id,
          toolCall: { toolCallId: callId },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
          ],
        }),
      )
      .then(({ outcome }) => {
        if (outcome.outcome === 'cancelled') return 'cancelled';
        return outcome.optionId === 'allow-once' ? 'allowed-once' : 'rejected';
      });
  });

  async function resumeSessionCommon(params, signal, replay) {
    assertOpen();
    await waitUntilReady(signal);
    assertOpen();
    validateWorkspaceParams(params, RequestError);
    const sessionId = brandString(params.sessionId);

    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      if (!(await sameDirectory(existing.agent.session.header.cwd, params.cwd))) {
        throw RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`);
      }
      if (replay) {
        await existing.replayHistory();
      }
      const { configOptions, models } = await existing.sessionSnapshot(signal);
      return { configOptions, ...(models ? { models } : {}) };
    }

    if (activating.has(sessionId) || ctx.sessions.get(sessionId) !== undefined) {
      throw RequestError.invalidParams(undefined, `session is already active: ${sessionId}`);
    }
    activating.add(sessionId);
    try {
      const persisted = (await persistence.stat(sessionId, { signal }))?.header;
      if (persisted === undefined || persisted.origin === 'subagent') {
        throw RequestError.invalidParams(undefined, `session is not resumable: ${sessionId}`);
      }
      if (!(await sameDirectory(persisted.cwd, params.cwd))) {
        throw RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`);
      }

      let record;
      try {
        record = await OrcaAcpSession.resume(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          persistedPresetId: persisted.agentPreset,
          agentOptions: resolveAgentOptions(ctx),
          signal,
          notify,
        });
      } catch (error) {
        if (error instanceof AcpMcpConfigError) {
          throw RequestError.invalidParams(undefined, error.message);
        }
        throw error;
      }

      if (!(await sameDirectory(record.agent.session.header.cwd, params.cwd))) {
        await record.close('session/resume cwd mismatch');
        throw RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`);
      }
      if (closed) {
        await record.close('connection closed during session/resume');
        throw RequestError.internalError(undefined, 'connection closed during session/resume');
      }

      sessions.set(sessionId, record);
      try {
        if (replay) {
          await record.replayHistory();
        }
        const { configOptions, models } = await record.sessionSnapshot(signal);
        return { configOptions, ...(models ? { models } : {}) };
      } catch (error) {
        sessions.delete(sessionId);
        await record.close('session/resume option discovery failed');
        throw error;
      }
    } finally {
      activating.delete(sessionId);
    }
  }

  const implementation = {
    async initialize(signal) {
      assertOpen();
      await waitUntilReady(signal);
      assertOpen();
      const route = await resolvePreferredSelection(ctx, deps, signal);
      imagePromptEnabled = await supportsAcpImagePrompts(ctx, route.provider, route.model);
      const modelState = isGrokDialect()
        ? (await buildGrokModelState(ctx, route, signal)) ?? buildGrokModelStateFromCatalog(
          loadProfileModelCatalog(),
          route.provider && route.model ? `${route.provider}/${route.model}` : undefined,
        )
        : undefined;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'deepseek-harness-orca-acp', version: '0.1.0' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: imagePromptEnabled, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {}, delete: {} },
        },
        authMethods: [],
        ...(modelState ? { _meta: { modelState } } : {}),
      };
    },

    async authenticate(signal) {
      assertOpen();
      await waitUntilReady(signal);
      assertOpen();
      return {};
    },

    async newSession(params, signal) {
      assertOpen();
      await waitUntilReady(signal);
      assertOpen();
      validateWorkspaceParams(params, RequestError);
      const sessionId = brandString(randomUUID());

      const agentOptions = await resolvePreferredSelection(ctx, deps, signal);

      let record;
      try {
        record = await OrcaAcpSession.create(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentOptions,
          signal,
          notify,
        });
      } catch (error) {
        if (error instanceof AcpMcpConfigError) {
          throw RequestError.invalidParams(undefined, error.message);
        }
        throw error;
      }

      if (closed) {
        await record.close('connection closed during session/new');
        throw RequestError.internalError(undefined, 'connection closed during session/new');
      }

      sessions.set(sessionId, record);
      try {
        const { configOptions, models } = await record.sessionSnapshot(signal);
        assertOpen();
        await ctx.sessions.flush(record.agent.session);
        assertOpen();
        return { sessionId, configOptions, ...(models ? { models } : {}) };
      } catch (error) {
        sessions.delete(sessionId);
        await record.close('session/new activation failed');
        throw error;
      }
    },

    loadSession(params, signal) {
      return resumeSessionCommon(params, signal, true);
    },

    resumeSession(params, signal) {
      return resumeSessionCommon(params, signal, false);
    },

    async listSessions(params, signal) {
      assertOpen();
      await waitUntilReady(signal);
      assertOpen();
      if (params.cwd !== undefined && params.cwd !== null && !isAbsolute(params.cwd)) {
        throw RequestError.invalidParams(undefined, `cwd must be an absolute path: ${params.cwd}`);
      }
      let cursor;
      try {
        cursor = decodeSessionListCursor(params.cursor);
      } catch (error) {
        throw RequestError.invalidParams(undefined, error.message);
      }
      const listed = await persistence.list({ signal });
      const filtered = await Promise.all(
        listed.map(async ({ header }) => {
          if (
            sessions.has(header.id) ||
            activating.has(header.id) ||
            ctx.sessions.get(header.id) !== undefined ||
            header.origin === 'subagent' ||
            header.cwd === undefined ||
            !isAbsolute(header.cwd)
          ) {
            return undefined;
          }
          if (params.cwd !== undefined && params.cwd !== null && !(await sameDirectory(header.cwd, params.cwd))) {
            return undefined;
          }
          return { sessionId: header.id, cwd: header.cwd, createdAt: header.createdAt };
        }),
      );
      const entries = filtered
        .filter((entry) => entry !== undefined)
        .sort((left, right) => right.createdAt - left.createdAt || compareSessionIds(left.sessionId, right.sessionId));
      const remaining =
        cursor === undefined ? entries : entries.filter((entry) => isAfterSessionListCursor(entry, cursor));
      const page = remaining.slice(0, DEFAULT_SESSION_LIST_PAGE_SIZE);
      const next = remaining.length > page.length ? page.at(-1) : undefined;
      return {
        sessions: page.map(({ sessionId, cwd }) => ({ sessionId, cwd })),
        ...(next === undefined ? {} : { nextCursor: encodeSessionListCursor(next) }),
      };
    },

    async setSessionConfigOption(params, signal) {
      assertOpen();
      const record = requireSession(brandString(params.sessionId));
      try {
        return { configOptions: await record.setConfig(params.configId, params.value, signal) };
      } catch (error) {
        if (error instanceof AcpModelConfigError) {
          throw RequestError.invalidParams(undefined, error.message);
        }
        throw error;
      }
    },

    async setSessionMode(params, signal) {
      assertOpen();
      const record = requireSession(brandString(params.sessionId));
      try {
        await record.setConfig('mode', params.modeId, signal);
        return {};
      } catch (error) {
        if (error instanceof AcpModelConfigError) {
          throw RequestError.invalidParams(undefined, error.message);
        }
        throw error;
      }
    },

    async closeSession(params) {
      assertOpen();
      const sessionId = brandString(params.sessionId);
      const record = requireSession(sessionId);
      try {
        await record.close('ACP session closed');
      } catch (error) {
        throw RequestError.internalError(undefined, `session close failed: ${errorChain(error)}`);
      } finally {
        if (sessions.get(sessionId) === record) sessions.delete(sessionId);
      }
      return {};
    },

    async deleteSession(params, signal) {
      assertOpen();
      await waitUntilReady(signal);
      assertOpen();
      const sessionId = brandString(params.sessionId);
      const active = sessions.get(sessionId);
      if (active) {
        try {
          await active.close('ACP session deleted');
        } finally {
          if (sessions.get(sessionId) === active) sessions.delete(sessionId);
        }
      }
      const snapshot = await persistence.stat(sessionId, { signal }).catch(() => undefined);
      const filePath = snapshot?.location?.path;
      if (typeof filePath === 'string' && filePath.length > 0) {
        const parentDir = dirname(filePath);
        if (basename(parentDir) === sessionId) {
          await rm(parentDir, { recursive: true, force: true }).catch(() => {});
        } else {
          await rm(filePath, { force: true }).catch(() => {});
        }
      }
      return {};
    },

    async prompt(params, requestSignal) {
      assertOpen();
      const record = requireSession(brandString(params.sessionId));
      return record.prompt(params, imagePromptEnabled, requestSignal);
    },

    cancel(params) {
      sessions.get(brandString(params.sessionId))?.cancel();
      return Promise.resolve();
    },
  };

  const stdoutWebStream =
    globalThis[ACP_STDOUT_SYMBOL] ?? Writable.toWeb(process.stdout);
  const stdinWebStream = Readable.toWeb(process.stdin);
  const stream = ndJsonStream(stdoutWebStream, stdinWebStream);

  const app = createAcpAgentApp({ name: 'deepseek-harness-orca-acp' })
    .onRequest(methods.agent.initialize, ({ signal }) => implementation.initialize(signal))
    .onRequest(methods.agent.authenticate, ({ signal }) => implementation.authenticate(signal))
    .onRequest(methods.agent.session.new, ({ params, signal }) => implementation.newSession(params, signal))
    .onRequest(methods.agent.session.load, ({ params, signal }) => implementation.loadSession(params, signal))
    .onRequest(methods.agent.session.list, ({ params, signal }) => implementation.listSessions(params, signal))
    .onRequest(methods.agent.session.resume, ({ params, signal }) => implementation.resumeSession(params, signal))
    .onRequest(methods.agent.session.close, ({ params }) => implementation.closeSession(params))
    .onRequest(methods.agent.session.delete, ({ params, signal }) => implementation.deleteSession(params, signal))
    .onRequest(methods.agent.session.setConfigOption, ({ params, signal }) =>
      implementation.setSessionConfigOption(params, signal),
    )
    .onRequest(methods.agent.session.setMode, ({ params, signal }) => implementation.setSessionMode(params, signal))
    .onRequest(methods.agent.session.prompt, ({ params, signal }) => implementation.prompt(params, signal))
    .onNotification(methods.agent.session.cancel, ({ params }) => implementation.cancel(params));

  const connection = app.connect(stream);
  const conn = connection.client;

  const prefsPath = resolveBridgePrefsPath();
  const prefsDir = dirname(prefsPath);
  const prefsFile = basename(prefsPath);
  let prefsWatcher;
  let prefsDebounceTimer;
  try {
    prefsWatcher = watch(prefsDir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (filename !== null && filename !== undefined && String(filename) !== prefsFile) return;
      if (prefsDebounceTimer !== undefined) clearTimeout(prefsDebounceTimer);
      prefsDebounceTimer = setTimeout(() => {
        prefsDebounceTimer = undefined;
        if (closed) return;
        for (const record of sessions.values()) {
          record.topologyChanged();
        }
      }, 150);
      prefsDebounceTimer.unref?.();
    });
    prefsWatcher.on('error', () => {
      // Ignore transient filesystem watcher errors
    });
    prefsWatcher.unref?.();
  } catch {
    // Ignore watcher setup error when parent directory does not exist yet
  }

  let quiescing;
  const quiesce = () => {
    if (quiescing !== undefined) return quiescing;
    closed = true;
    readyGate.dispose();
    if (prefsDebounceTimer !== undefined) {
      clearTimeout(prefsDebounceTimer);
      prefsDebounceTimer = undefined;
    }
    if (prefsWatcher !== undefined) {
      try {
        prefsWatcher.close();
      } catch {
        // Ignore watcher close errors
      }
      prefsWatcher = undefined;
    }
    const records = [...sessions.values()];
    quiescing = (async () => {
      const disposals = await Promise.allSettled(records.map((r) => r.close('ACP bridge disposed')));
      for (const record of records) {
        if (sessions.get(record.agent.session.id) === record) {
          sessions.delete(record.agent.session.id);
        }
      }
      const failures = disposals.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (failures.length > 0) {
        const detail = failures.map((f) => errorChain(f)).join('; ');
        logger.warn(`orca-acp: teardown warnings: ${detail}`);
      }
    })();
    return quiescing;
  };

  void connection.closed
    .catch((error) => {
      logger.warn(`orca-acp: connection closed with error: ${String(error)}`);
    })
    .then(quiesce)
    .finally(() => {
      // Allow Cordis fiber teardown in background, then exit cleanly when stdio disconnects.
      setTimeout(() => {
        void ctx.fiber.dispose().finally(() => process.exit(0));
      }, 20);
    });

  ctx.effect(() => quiesce, 'orca-acp.connection');
}
