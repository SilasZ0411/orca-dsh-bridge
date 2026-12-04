export function buildInitializeResult(protocolVersion, modelState, imagePromptEnabled) {
  return {
    protocolVersion,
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
}
