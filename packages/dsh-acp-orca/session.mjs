import {
  AcpContentError,
  admitAcpPrompt,
  assistantBlockToAcp,
  turnEndToStopReason,
} from './content.mjs';
import { mountAcpMcpServers } from './mcp.mjs';
import { OrcaAcpModelControl } from './model-control.mjs';
import { assistantUpdates, toolCallUpdate, toolResultUpdate } from './updates.mjs';

export class OrcaAcpSession {
  #modelControl;
  #outputTail = Promise.resolve();
  #inflight;
  #closing;
  #streamedSteps = new Map();
  #attemptToStepKey = new Map();

  constructor(ctx, deps, handle, notify) {
    this.ctx = ctx;
    this.deps = deps;
    this.agent = handle.agent;
    this.notify = notify;
    this.disposeAgent = () => handle.dispose();
    this.#modelControl = new OrcaAcpModelControl(
      ctx,
      handle.agent.session,
      handle.agent.model,
      deps.dshLlm.ReasoningEffortId,
    );
  }

  static async create(ctx, deps, options) {
    const presets = ctx.get('agentPresets');
    let agentPreset;
    let resolvedPresetId;
    if (presets) {
      const resolved = await presets.resolve(options.presetId);
      resolvedPresetId = resolved.id;
      agentPreset = resolved.id;
    }

    const handle = await ctx.agents.create({
      sessionId: options.sessionId,
      meta: {
        cwd: options.cwd,
        ...(agentPreset !== undefined ? { agentPreset } : {}),
      },
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx) => {
        deps.dshAgent.installModelSelection(agentCtx);
        if (presets && resolvedPresetId !== undefined) {
          await presets.mount(agentCtx, resolvedPresetId);
        }
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd, deps.dshMcpClient);
      },
    });
    return new OrcaAcpSession(ctx, deps, handle, options.notify);
  }

  static async resume(ctx, deps, options) {
    const presets = ctx.get('agentPresets');
    let resolvedPresetId;
    if (presets) {
      try {
        const resolved = await presets.resolve(options.persistedPresetId);
        resolvedPresetId = resolved.id;
      } catch {
        // Fall back to default preset if a historical preset was removed.
        resolvedPresetId = (await presets.resolve()).id;
      }
    }

    const handle = await ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx) => {
        deps.dshAgent.installModelSelection(agentCtx);
        if (presets && resolvedPresetId !== undefined) {
          await presets.mount(agentCtx, resolvedPresetId);
        }
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd, deps.dshMcpClient);
      },
    });
    return new OrcaAcpSession(ctx, deps, handle, options.notify);
  }

  owns(agent) {
    return this.agent === agent;
  }

  ownsSession(session) {
    return this.agent.session === session;
  }

  get currentAcpMode() {
    return this.#modelControl.currentAcpMode;
  }

  configOptions(signal) {
    this.#assertActive();
    return this.#modelControl.options(signal);
  }

  sessionSnapshot(signal) {
    this.#assertActive();
    return this.#modelControl.sessionSnapshot(signal);
  }

  async setConfig(configId, value, signal) {
    this.#assertActive();
    const configOptions = await this.#modelControl.set(configId, value, signal);
    if (this.#closing === undefined) {
      this.#enqueueUpdate({
        sessionId: this.agent.session.id,
        update: { sessionUpdate: 'config_option_update', configOptions },
      });
      await this.drainUpdates();
    }
    return configOptions;
  }

  topologyChanged() {
    if (this.#closing !== undefined) return;
    void this.#modelControl
      .options()
      .then((configOptions) => {
        if (this.#closing !== undefined) return;
        this.#enqueueUpdate({
          sessionId: this.agent.session.id,
          update: { sessionUpdate: 'config_option_update', configOptions },
        });
      })
      .catch((error) => {
        this.ctx.logger.warn(`orca-acp: config-option update failed: ${String(error)}`);
      });
  }

  /**
   * Replay historical turns when an ACP client connects via `session/load`.
   */
  async replayHistory() {
    const session = this.agent.session;
    const total = Number(session.seq ?? 0);
    for (let i = 0; i < total; i++) {
      const event = session.eventAt(i);
      if (!event) continue;

      if (event.type === 'user/message') {
        if (event.data?.source?.kind !== 'user') continue;
        for (const block of event.data.content ?? []) {
          if (block.type === 'text' && block.text.length > 0) {
            await this.notify({
              sessionId: session.id,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: block.text },
              },
            });
          } else {
            const converted = await assistantBlockToAcp(this.ctx, block).catch(() => undefined);
            if (converted !== undefined) {
              await this.notify({
                sessionId: session.id,
                update: { sessionUpdate: 'user_message_chunk', content: converted },
              });
            }
          }
        }
      } else if (event.type === 'assistant/message') {
        for (const update of await assistantUpdates(
          this.ctx,
          session,
          event,
          assistantBlockToAcp,
          { skipStreamedText: false, skipStreamedReasoning: false, includeUsage: false },
        )) {
          await this.notify({ sessionId: session.id, update });
        }
      } else if (event.type === 'tool/call') {
        await this.notify({ sessionId: session.id, update: toolCallUpdate(event) });
      } else if (event.type === 'tool/result') {
        await this.notify({
          sessionId: session.id,
          update: await toolResultUpdate(this.ctx, event, assistantBlockToAcp),
        });
      }
    }
  }

  /**
   * Live token-by-token streaming from `agent/assistant-stream`.
   */
  onAssistantStream(frame) {
    if (!frame || this.#closing !== undefined) return;

    if (frame.type === 'start') {
      const key = `${frame.turn}:${frame.step}`;
      if (frame.attemptId !== undefined) {
        this.#attemptToStepKey.set(frame.attemptId, key);
      }
      this.#streamedSteps.set(key, { text: false, reasoning: false });
      return;
    }

    if (frame.type === 'chunk') {
      const key = frame.attemptId !== undefined
        ? this.#attemptToStepKey.get(frame.attemptId)
        : (frame.turn !== undefined && frame.step !== undefined ? `${frame.turn}:${frame.step}` : undefined);
      let state = key !== undefined ? this.#streamedSteps.get(key) : undefined;
      if (!state && key !== undefined) {
        state = { text: false, reasoning: false };
        this.#streamedSteps.set(key, state);
      }
      const chunk = frame.chunk;
      if (!chunk) return;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (state) state.text = true;
        this.#enqueueUpdate({
          sessionId: this.agent.session.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: chunk.text },
          },
        });
      } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (state) state.reasoning = true;
        this.#enqueueUpdate({
          sessionId: this.agent.session.id,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: chunk.text },
          },
        });
      }
      return;
    }

    if (frame.type === 'end') {
      const key = frame.attemptId !== undefined
        ? this.#attemptToStepKey.get(frame.attemptId)
        : (frame.turn !== undefined && frame.step !== undefined ? `${frame.turn}:${frame.step}` : undefined);
      if (frame.attemptId !== undefined) {
        this.#attemptToStepKey.delete(frame.attemptId);
      }
      // Keep flags if committed (for assistant/message dedup); clear if abandoned.
      if (frame.outcome?.kind !== 'committed' && key !== undefined) {
        this.#streamedSteps.delete(key);
      }
    }
  }

  async prompt(params, imageEnabled, requestSignal) {
    this.#assertActive();
    const { RequestError } = this.deps.acpSdk;
    const { createUserMessage, errorChain } = this.deps.dshLlm;

    if (this.#inflight !== undefined) {
      throw RequestError.invalidParams(undefined, 'a prompt is already in flight for this session');
    }

    let resolveCompletion;
    let rejectCompletion;
    const completionPromise = new Promise((res, rej) => {
      resolveCompletion = res;
      rejectCompletion = rej;
    });

    let finishAdmission;
    const admissionDone = new Promise((res) => {
      finishAdmission = res;
    });

    let resolveCancellationDone;
    let rejectCancellationDone;
    const cancellationDonePromise = new Promise((res, rej) => {
      resolveCancellationDone = res;
      rejectCancellationDone = rej;
    });

    const admissionController = new AbortController();
    const inflight = {
      resolve: resolveCompletion,
      reject: rejectCompletion,
      messageId: undefined,
      messageQueued: false,
      turn: undefined,
      endReason: undefined,
      admissionDone,
      finishAdmission,
      admissionController,
      cancellationDone: {
        promise: cancellationDonePromise,
        resolve: resolveCancellationDone,
        reject: rejectCancellationDone,
      },
      cancelStartedIdle: false,
      settlementStarted: false,
      outputError: undefined,
      agentError: undefined,
    };

    this.#inflight = inflight;
    const onRequestAbort = () => {
      this.#cancelPrompt('ACP prompt request cancelled');
    };
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
    if (requestSignal?.aborted === true) onRequestAbort();

    try {
      let admissionFailure;
      const promptSelection = this.agent.model.current();
      try {
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw RequestError.internalError(undefined, 'prompt was not queued: the agent was disposed');
        }
        const content = await admitAcpPrompt(
          this.ctx,
          promptSelection,
          params.prompt,
          imageEnabled,
          admissionController.signal,
          this.deps.dshAttachment.isImageAdmissionError,
        );
        admissionController.signal.throwIfAborted();
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw RequestError.internalError(undefined, 'prompt was not queued: the agent was disposed');
        }
        const message = createUserMessage({
          content,
          source: { kind: 'user' },
        });
        inflight.messageId = message.id;
        inflight.messageQueued = true;
        try {
          this.agent.followup(message);
        } catch (error) {
          inflight.messageQueued = false;
          throw error;
        }
      } catch (error) {
        admissionFailure = error;
      } finally {
        inflight.finishAdmission();
      }

      if (inflight.admissionController.signal.aborted) {
        this.#settleAfterQuiescence(inflight);
        return { stopReason: await completionPromise };
      }
      if (admissionFailure !== undefined) {
        this.#inflight = undefined;
        if (admissionFailure instanceof AcpContentError) {
          throw admissionFailure.kind === 'invalid'
            ? RequestError.invalidParams(undefined, admissionFailure.message)
            : RequestError.internalError(undefined, admissionFailure.message);
        }
        if (admissionFailure instanceof RequestError) throw admissionFailure;
        throw RequestError.internalError(undefined, `prompt was not queued: ${errorChain(admissionFailure)}`);
      }

      this.#settleAfterQuiescence(inflight);
      return { stopReason: await completionPromise };
    } finally {
      requestSignal?.removeEventListener('abort', onRequestAbort);
    }
  }

  cancel() {
    const inflight = this.#inflight;
    this.#cancelPrompt('ACP prompt cancelled');
    if (inflight === undefined) this.agent.cancel({ kind: 'user' });
  }

  onSessionEvent(session, event) {
    if (event.type === 'turn/start' && this.#inflight?.turn !== undefined) {
      this.#inflight.turn = event.data.turn;
      this.#inflight.endReason = undefined;
    }

    try {
      if (event.type === 'assistant/message') {
        const key = `${event.data.turn}:${event.data.step}`;
        const streamed = this.#streamedSteps.get(key);
        this.#streamedSteps.delete(key);

        const inflight = this.#inflight?.turn === event.data.turn ? this.#inflight : undefined;
        const previous = this.#outputTail;
        const delivery = previous.then(async () => {
          const updates = await assistantUpdates(
            this.ctx,
            session,
            event,
            assistantBlockToAcp,
            {
              skipStreamedText: streamed?.text === true,
              skipStreamedReasoning: streamed?.reasoning === true,
              includeUsage: true,
            },
          );
          for (const update of updates) {
            await this.notify({ sessionId: this.agent.session.id, update });
          }
        });
        this.#outputTail = delivery.catch((error) => {
          if (inflight !== undefined) inflight.outputError ??= error;
          this.ctx.logger.warn(`orca-acp: assistant output conversion failed: ${String(error)}`);
        });
      } else if (event.type === 'tool/call') {
        this.#enqueueUpdate({
          sessionId: this.agent.session.id,
          update: toolCallUpdate(event),
        });
      } else if (event.type === 'tool/result') {
        const previous = this.#outputTail;
        this.#outputTail = previous
          .then(async () =>
            this.notify({
              sessionId: this.agent.session.id,
              update: await toolResultUpdate(this.ctx, event, assistantBlockToAcp),
            }),
          )
          .catch((error) => {
            this.ctx.logger.warn(`orca-acp: tool-result delivery failed: ${String(error)}`);
          });
      }
    } finally {
      const inflight = this.#inflight;
      if (inflight !== undefined && event.type === 'turn/end' && inflight.turn === event.data.turn) {
        inflight.endReason = event.data.reason;
        inflight.agentError = undefined;
      }
    }
  }

  onInboxClaimed(message, turn) {
    if (this.#inflight !== undefined && this.#inflight.messageId === message.id) {
      this.#inflight.turn = turn;
    }
  }

  onAgentError(error) {
    const inflight = this.#inflight;
    if (inflight === undefined || !inflight.messageQueued) return;
    const { errorChain } = this.deps.dshLlm;
    inflight.agentError = new Error(errorChain(error));
    this.#settleAfterQuiescence(inflight);
  }

  onAgentStatus(status) {
    const inflight = this.#inflight;
    if (inflight === undefined || !inflight.messageQueued || !inflight.admissionController.signal.aborted) return;
    if (status === 'idle' || inflight.cancelStartedIdle) {
      inflight.cancellationDone.resolve(this.#outputTail);
    }
  }

  drainUpdates() {
    return this.#outputTail;
  }

  close(detail) {
    if (this.#closing !== undefined) return this.#closing;
    this.#closing = (async () => {
      const { errorChain } = this.deps.dshLlm;
      const failures = [];
      const inflight = this.#inflight;
      this.#cancelPrompt(detail);
      if (inflight === undefined || !inflight.messageQueued) {
        this.agent.cancel({ kind: 'user' });
      }
      try {
        await inflight?.admissionDone;
        await this.agent.whenIdle();
        await this.#outputTail;
      } catch (error) {
        failures.push(new Error('ACP session activity drain failed', { cause: error }));
      }
      const subagents = this.ctx.get('subagents');
      try {
        await subagents?.drainDescendants([this.agent]);
      } catch (error) {
        this.ctx.logger.warn(`orca-acp: subagent teardown failed: ${errorChain(error)}`);
        failures.push(new Error('subagent teardown failed', { cause: error }));
      }
      try {
        await this.ctx.sessions.flush(this.agent.session);
      } catch (error) {
        failures.push(new Error('ACP session persistence flush failed', { cause: error }));
      }
      try {
        await this.disposeAgent();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `ACP session teardown failed: ${failures.map((f) => errorChain(f)).join('; ')}`,
        );
      }
    })();
    return this.#closing;
  }

  #enqueueUpdate(notification) {
    const previous = this.#outputTail;
    this.#outputTail = previous
      .then(() => this.notify(notification))
      .catch((error) => {
        this.ctx.logger.warn(`orca-acp: update delivery failed: ${String(error)}`);
      });
  }

  #assertActive() {
    if (this.#closing !== undefined) {
      throw this.deps.acpSdk.RequestError.invalidParams(undefined, `session is closing: ${this.agent.session.id}`);
    }
  }

  #cancelPrompt(detail) {
    const inflight = this.#inflight;
    if (inflight === undefined) return;
    const firstCancellation = !inflight.admissionController.signal.aborted;
    if (firstCancellation) inflight.cancelStartedIdle = this.agent.status === 'idle';
    inflight.admissionController.abort(new Error(detail));
    this.#settleAfterQuiescence(inflight);
    if (!inflight.messageQueued) {
      inflight.cancellationDone.resolve();
      return;
    }
    this.agent.cancel({ kind: 'user' });
    if (firstCancellation) {
      const done = inflight.cancellationDone;
      void this.agent.whenIdle().then(() => done.resolve(this.#outputTail), done.reject);
    }
  }

  #settleAfterQuiescence(inflight) {
    if (inflight.settlementStarted) return;
    inflight.settlementStarted = true;
    const { RequestError } = this.deps.acpSdk;
    const { errorChain } = this.deps.dshLlm;

    void (async () => {
      await inflight.admissionDone;
      if (inflight.messageQueued) {
        const subagents = this.ctx.get('subagents');
        const cancelled = inflight.cancellationDone.promise;
        const isCancelled = () => inflight.admissionController.signal.aborted;
        const idleAt = (seq) => this.agent.status === 'idle' && this.agent.session.seq === seq;
        while (true) {
          await Promise.race([this.agent.whenIdle(), cancelled]);
          if (isCancelled()) break;
          const idleSeq = this.agent.session.seq;
          const children = subagents ? await Promise.race([subagents.waitForTreeWork(this.agent), cancelled]) : false;
          if (isCancelled()) break;
          if (children || !idleAt(idleSeq)) continue;
          await this.#outputTail;
          if (isCancelled() || idleAt(idleSeq)) break;
        }
        if (isCancelled()) await cancelled;
      }
      if (this.#inflight !== inflight) return;
      this.#inflight = undefined;
      if (inflight.admissionController.signal.aborted) {
        inflight.resolve('cancelled');
        return;
      }
      if (inflight.outputError !== undefined) {
        inflight.reject(RequestError.internalError(undefined, `assistant output delivery failed: ${inflight.outputError.message}`));
        return;
      }
      if (inflight.agentError !== undefined) {
        inflight.reject(RequestError.internalError(undefined, `turn failed: ${inflight.agentError.message}`));
        return;
      }
      const end = inflight.endReason;
      if (end === undefined) {
        inflight.resolve('cancelled');
      } else if (end.kind === 'error') {
        inflight.reject(RequestError.internalError(undefined, `turn failed: ${end.error.message}`));
      } else {
        inflight.resolve(turnEndToStopReason(end));
      }
    })().catch((error) => {
      if (this.#inflight !== inflight) return;
      this.#inflight = undefined;
      inflight.reject(RequestError.internalError(undefined, `prompt settlement failed: ${errorChain(error)}`));
    });
  }
}
