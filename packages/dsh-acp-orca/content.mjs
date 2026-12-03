const IMAGE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class AcpContentError extends Error {
  constructor(message, kind, options) {
    super(message, options);
    this.name = 'AcpContentError';
    this.kind = kind;
  }
}

function decodeImage(block) {
  if (!IMAGE_MEDIA_TYPES.has(block.mimeType)) {
    throw new AcpContentError('image mimeType must be image/png, image/jpeg, image/webp, or image/gif', 'invalid');
  }
  if (!CANONICAL_BASE64.test(block.data)) {
    throw new AcpContentError('image data must be canonical base64', 'invalid');
  }
  const data = Buffer.from(block.data, 'base64');
  if (data.toString('base64') !== block.data) {
    throw new AcpContentError('image data must be canonical base64', 'invalid');
  }
  return { data, mediaType: block.mimeType };
}

async function assertImageRoute(ctx, route, signal) {
  const provider = route?.provider;
  const model = route?.model;
  const llm = ctx.get('llm');
  if (!provider || !model || !llm) {
    throw new AcpContentError('the current model route could not be resolved for image input', 'invalid');
  }
  let info;
  try {
    info = await llm.resolveModelInfo(provider, model, signal);
  } catch (error) {
    throw new AcpContentError('the current model route could not be verified for image input', 'internal', { cause: error });
  }
  if (!info.inputModalities || !info.inputModalities.includes('image')) {
    throw new AcpContentError(`model "${model}" does not declare image input`, 'invalid');
  }
}

export async function supportsAcpImagePrompts(ctx, provider, model) {
  const attachments = ctx.get('attachments');
  const llm = ctx.get('llm');
  if (!attachments || !llm) return false;
  if (!attachments.imageLimits?.mediaTypes?.some((m) => IMAGE_MEDIA_TYPES.has(m))) return false;
  if (!provider || !model) {
    // Advertise image capability when attachment store is mounted and at least one configured model accepts images.
    try {
      for (const p of llm.listProviders()) {
        for (const m of await llm.listModels(p.id)) {
          if (m.inputModalities?.includes('image')) return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }
  try {
    const info = await llm.resolveModelInfo(provider, model);
    return info.inputModalities?.includes('image') === true;
  } catch {
    return false;
  }
}

function resourceLinkText(block) {
  return `\n[resource_link name=${JSON.stringify(block.name)} uri=${JSON.stringify(block.uri)}]\n`;
}

export async function admitAcpPrompt(ctx, route, prompt, imageEnabled, signal, isImageAdmissionError) {
  const images = [];
  for (const block of prompt) {
    switch (block.type) {
      case 'text':
      case 'resource_link':
        break;
      case 'image':
        if (!imageEnabled) {
          throw new AcpContentError('inline image prompts were not advertised by this connection', 'invalid');
        }
        images.push(decodeImage(block));
        break;
      case 'audio':
        throw new AcpContentError('audio prompt content is not supported', 'invalid');
      case 'resource':
        throw new AcpContentError('embedded resource prompt content is not supported', 'invalid');
      default:
        throw new AcpContentError('unsupported ACP prompt content', 'invalid');
    }
  }

  let refs = [];
  if (images.length > 0) {
    const attachments = ctx.get('attachments');
    if (!attachments) throw new AcpContentError('no attachment store is mounted', 'invalid');
    await assertImageRoute(ctx, route, signal);
    signal.throwIfAborted();
    try {
      refs = await attachments.saveImages(images);
    } catch (error) {
      if (isImageAdmissionError?.(error)) {
        throw new AcpContentError(error.message, 'invalid', { cause: error });
      }
      throw new AcpContentError('unable to persist the prompt image batch', 'internal', { cause: error });
    }
    signal.throwIfAborted();
  }

  const content = [];
  let pendingText = '';
  let imageIndex = 0;
  const flushText = () => {
    if (pendingText.length === 0) return;
    content.push({ type: 'text', text: pendingText });
    pendingText = '';
  };
  for (const block of prompt) {
    switch (block.type) {
      case 'text':
        pendingText += block.text;
        break;
      case 'resource_link':
        pendingText += resourceLinkText(block);
        break;
      case 'image': {
        flushText();
        content.push({ type: 'image', attachment: refs[imageIndex++] });
        break;
      }
      default:
        break;
    }
  }
  flushText();
  if (!content.some((b) => b.type === 'image' || (b.type === 'text' && b.text.trim().length > 0))) {
    throw new AcpContentError('empty prompt', 'invalid');
  }
  return content;
}

export async function assistantBlockToAcp(ctx, block) {
  if (block.type === 'text') {
    return block.text.length === 0 ? undefined : { type: 'text', text: block.text };
  }
  if (block.type !== 'image') return undefined;
  const attachments = ctx.get('attachments');
  if (!attachments) {
    throw new AcpContentError('cannot deliver assistant image: no attachment store is mounted', 'internal');
  }
  let stored;
  try {
    stored = await attachments.readImage(block.attachment);
  } catch (error) {
    throw new AcpContentError('cannot deliver assistant image: the attachment is unavailable or corrupt', 'internal', { cause: error });
  }
  return {
    type: 'image',
    data: Buffer.from(stored.data).toString('base64'),
    mimeType: stored.ref.mediaType,
  };
}

export function turnEndToStopReason(reason) {
  switch (reason?.kind) {
    case 'completed':
      return 'end_turn';
    case 'max-tokens':
      return 'max_tokens';
    case 'aborted':
      return 'end_turn';
    case 'interrupted':
      return 'cancelled';
    case 'blocked':
    case 'error':
    default:
      return 'end_turn';
  }
}
