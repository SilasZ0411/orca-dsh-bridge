// Parse the data forms used in Cordis patches. The catalog only reads the
// explicit schema paths below and never resolves YAML tags, anchors or aliases.
function mapping(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function string(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// Track quoted and nested flow values when looking for structural punctuation.
function scan(text, delimiter, inFlow = false) {
  const stack = [];
  const separators = [];
  const comments = [];
  let quote;
  let tokenStart = true;
  let adjacentKey = false;
  let end = text.length;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if ((quote === '"' && c === '\\') || (quote === "'" && c === "'" && text[i + 1] === "'")) {
        i++;
      } else if (c === quote) {
        quote = undefined;
        adjacentKey = true;
      }
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      const newline = text.indexOf('\n', i);
      if (newline === -1) {
        end = i;
        break;
      }
      comments.push([i, newline]);
      i = newline;
      continue;
    }
    if (/\s/.test(c)) continue;
    if (tokenStart && (c === '"' || c === "'")) {
      quote = c;
      tokenStart = false;
      continue;
    }
    const pair = c === ':' && (adjacentKey || /[\s[\]{},]/.test(text[i + 1] ?? ' '));
    if (!stack.length && c === delimiter && (c !== ':' || pair)) {
      separators.push(i);
    }
    if (c === '[' || c === '{') {
      if (tokenStart || inFlow || stack.length) {
        stack.push(c === '[' ? ']' : '}');
        tokenStart = true;
        adjacentKey = false;
        continue;
      }
    } else if (stack.length && c === stack.at(-1)) {
      stack.pop();
    }
    tokenStart = pair || (c === ',' && (inFlow || stack.length > 0));
    adjacentKey = false;
  }
  return { separators, comments, end, open: Boolean(quote || stack.length) };
}

const foldQuotedBreak = (breaks) => breaks.length === 1 ? ' ' : breaks.slice(1);

function inlineValue(text, depth) {
  if (depth > 80) throw new SyntaxError('YAML nesting limit exceeded');
  text = text.trim();
  if (!text || /^(?:null|~)$/i.test(text)) return null;

  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw new SyntaxError('Invalid quoted YAML scalar');
    return text.slice(1, -1).replace(/\n+/g, foldQuotedBreak).replace(/''/g, "'");
  }
  if (text.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\[\s\S])*"$/.test(text)) throw new SyntaxError('Invalid quoted YAML scalar');
    const escapes = {
      '0': '\0', a: '\x07', b: '\b', t: '\t', n: '\n', v: '\x0b',
      f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\',
      N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
    };
    return text.slice(1, -1).replace(/\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8}|[\s\S])|\n+/gi, (escape) => {
      if (escape.startsWith('\n')) return foldQuotedBreak(escape);
      const code = escape.slice(1);
      if (code.length > 1) return String.fromCodePoint(Number.parseInt(code.slice(1), 16));
      if (code === '\n') return '';
      if (Object.hasOwn(escapes, code)) return escapes[code];
      throw new SyntaxError('Invalid YAML escape');
    });
  }
  if (!text.startsWith('[') && !text.startsWith('{')) return text.replace(/\n+/g, ' ');

  const sequence = text.startsWith('[');
  if (!text.endsWith(sequence ? ']' : '}')) throw new SyntaxError('Invalid YAML flow collection');
  const body = text.slice(1, -1);
  const { separators } = scan(body, ',', true);
  const result = sequence ? [] : Object.create(null);
  let start = 0;
  for (const end of [...separators, body.length]) {
    const item = body.slice(start, end).trim();
    start = end + 1;
    if (!item && end === body.length) break;
    const colon = scan(item, ':', true).separators[0];
    if (sequence && colon === undefined) {
      result.push(inlineValue(item, depth + 1));
    } else if (sequence) {
      const entry = Object.create(null);
      setFlowPair(entry, item, colon, depth + 1);
      result.push(entry);
    } else {
      setFlowPair(result, item, colon, depth + 1);
    }
  }
  return result;
}

function setFlowPair(result, item, colon, depth) {
  const key = inlineValue(colon === undefined ? item : item.slice(0, colon), depth);
  if (typeof key !== 'string') return;
  result[key] = colon === undefined ? null : inlineValue(item.slice(colon + 1), depth);
}

const sequenceItem = /^-(?:[ \t]+|$)/;
const blockHeader = /^([|>])([+-][1-9]?|[1-9][+-]?)?$/;

function parseDocument(rows) {
  let cursor = 0;
  const describe = (row) => {
    const indent = /^ */.exec(row)[0].length;
    const raw = row.slice(indent);
    return { indent, text: raw.slice(0, scan(raw).end).trimEnd() };
  };
  const peek = () => {
    while (cursor < rows.length) {
      const line = describe(rows[cursor]);
      if (line.text.trim()) return line;
      cursor++;
    }
  };

  function blockScalar(header, parentIndent) {
    const [, style, modifiers = ''] = header;
    const explicitIndent = /[1-9]/.exec(modifiers);
    let indent = explicitIndent ? parentIndent + Number(explicitIndent[0]) : undefined;
    const lines = [];
    while (cursor < rows.length) {
      const raw = rows[cursor];
      const leading = /^ */.exec(raw)[0].length;
      if (raw.trim()) {
        if (leading <= parentIndent || (indent !== undefined && leading < indent)) break;
        indent ??= leading;
      }
      lines.push(raw.trim() ? raw.slice(indent) : '');
      cursor++;
    }
    const lastContent = lines.findLastIndex((line) => line !== '');
    let value = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const next = lines[i + 1];
      const fold = style === '>' && i < lastContent && line && !/^\s/.test(line);
      if (fold && next && !/^\s/.test(next)) value += line + ' ';
      else if (fold && next === '' && !/^\s/.test(lines.slice(i + 1).find(Boolean) ?? '')) value += line;
      else value += line + '\n';
    }
    if (modifiers.includes('+')) return value;
    const stripped = value.replace(/\n+$/, '');
    return modifiers.includes('-') || lastContent < 0 ? stripped : stripped + '\n';
  }

  function readValue(text, indent, depth, allowIndentless) {
    const block = blockHeader.exec(text);
    if (block) return blockScalar(block, indent);
    if (!text) {
      const next = peek();
      if (next && (next.indent > indent ||
          (allowIndentless && next.indent === indent && sequenceItem.test(next.text)))) {
        cursor++;
        return readNode(next, depth + 1);
      }
      return null;
    }

    let state = scan(text);
    while (state.open && cursor < rows.length) {
      // Rescan with the original quote context. A # in a continued quoted
      // value is data, while a flow comment ends at the physical newline.
      const raw = rows[cursor++].trim();
      text += '\n' + raw;
      state = scan(text);
    }
    if (state.open) throw new SyntaxError('Unterminated YAML value');

    if (state.comments.length) {
      let start = 0;
      const pieces = [];
      for (const [from, to] of state.comments) {
        pieces.push(text.slice(start, from).trimEnd());
        start = to;
      }
      text = pieces.join('') + text.slice(start, state.end);
    } else {
      text = text.slice(0, state.end);
    }
    if (!/^[\s"'[{]/.test(text)) {
      // Plain scalars may continue on indented physical lines.
      while (peek()?.indent > indent) {
        const next = peek();
        if (sequenceItem.test(next.text) || scan(next.text, ':').separators.length) break;
        text += ' ' + next.text;
        cursor++;
      }
    }
    return inlineValue(text, depth);
  }

  function readNode(line, depth) {
    if (depth > 80) throw new SyntaxError('YAML nesting limit exceeded');
    const { indent } = line;
    const isSequence = sequenceItem.test(line.text);
    const result = isSequence ? [] : Object.create(null);
    while (line?.indent === indent) {
      const item = sequenceItem.exec(line.text);
      if (isSequence) {
        if (!item) break;
        const text = line.text.slice(item[0].length);
        const childIndent = indent + item[0].length;
        if (sequenceItem.test(text) || scan(text, ':').separators.length) {
          result.push(readNode({ indent: childIndent, text }, depth + 1));
        } else {
          result.push(readValue(text, indent, depth, false));
        }
      } else {
        if (item) break;
        const colon = scan(line.text, ':').separators[0];
        if (colon === undefined) {
          if (Object.keys(result).length) throw new SyntaxError('Expected a YAML mapping key');
          return readValue(line.text, indent, depth, false);
        }
        const key = inlineValue(line.text.slice(0, colon), depth);
        const value = readValue(line.text.slice(colon + 1).trimStart(), indent, depth, true);
        if (typeof key === 'string') result[key] = value;
      }
      line = peek();
      if (line?.indent !== indent || sequenceItem.test(line.text) !== isSequence) break;
      cursor++;
    }
    return result;
  }

  const first = peek();
  if (!first) return null;
  cursor++;
  const document = readNode(first, 0);
  if (peek()) throw new SyntaxError('Unexpected YAML content after document root');
  return document;
}

function patchDocuments(text) {
  if (!text) return [];
  const docs = [];
  let rows = [];
  for (const row of text.replace(/^\uFEFF/, '').match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? []) {
    if (!row) continue;
    const line = row.replace(/\r?\n$|\r$/, '');
    if (/^(?:---|\.\.\.)(?:[ \t]*(?:#.*)?$|[ \t]+)/.test(line)) {
      docs.push(rows);
      rows = [];
      const rest = line.slice(3).trim();
      if (line.startsWith('---') && rest && !rest.startsWith('#')) rows.push(rest);
    } else if (!line.startsWith('%')) {
      rows.push(line);
    }
  }
  docs.push(rows);
  return docs.map((doc) => {
    try {
      return parseDocument(doc);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
      return null;
    }
  });
}

function entryConfig(docs, id) {
  for (const doc of docs) {
    const root = mapping(doc);
    const direct = root?.id === id ? root : undefined;
    const keyed = root && !Object.hasOwn(root, 'id') ? mapping(root[id]) : undefined;
    const entry = Array.isArray(doc)
      ? doc.find((item) => mapping(item)?.id === id)
      : direct ?? (keyed && (keyed.id === undefined || keyed.id === id) ? keyed : undefined);
    if (entry) return mapping(entry.config) ?? entry;
  }
  return undefined;
}

function providerLabel(id) {
  if (id === 'cpa') return 'CPA';
  if (id === 'deepseek-account') return 'DeepSeek 内置账号';
  if (id === 'deepseek-official') return 'DeepSeek API';
  return id;
}

function baseHost(baseURL) {
  const url = string(baseURL);
  if (!url) return 'configured';
  try {
    return new URL(url).host;
  } catch {
    return 'custom';
  }
}

function modelMetadata(models, reasoning) {
  if (!Array.isArray(models)) return [];
  return models.flatMap((value) => {
    const model = mapping(value);
    const id = string(model?.id);
    if (!id) return [];
    const efforts = Object.keys(mapping(model.reasoningEfforts) ?? {});
    const description = string(model.description) ? model.description : undefined;
    const defaultEffort = string(model.defaultEffort) ?? string(model.reasoning) ?? reasoning;
    const supportsImages = Array.isArray(model.input) && model.input.some((value) => string(value)?.toLowerCase() === 'image');
    const rawContextWindow = model.contextWindow;
    const contextWindow = typeof rawContextWindow === 'string' && /^\d+$/.test(rawContextWindow)
      ? Number(rawContextWindow)
      : rawContextWindow;
    return [{
      id,
      name: string(model.name) ?? id,
      efforts,
      ...(description ? { description } : {}),
      ...(efforts.includes(defaultEffort) ? { defaultEffort } : {}),
      ...(Array.isArray(model.input) ? { supportsImages } : {}),
      ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    }];
  });
}

export function readPatchMetadata(text) {
  const docs = patchDocuments(text);
  const table = entryConfig(docs, 'llm-pi-ai')?.providers;
  const providers = (Array.isArray(table) ? table.map((value) => [undefined, value]) :
    Object.entries(mapping(table) ?? {})).flatMap(([key, value]) => {
    const provider = mapping(value);
    const id = key ?? string(provider?.id);
    if (!provider || !id) return [];
    return [{
      id,
      label: string(provider.label) ?? string(provider.name) ?? providerLabel(id),
      baseHost: baseHost(provider.baseURL),
      models: modelMetadata(provider.models, string(provider.reasoning)),
    }];
  });
  const selection = entryConfig(docs, 'agent-default-model');
  const provider = string(selection?.provider);
  const model = string(selection?.model);
  return {
    agentPreset: string(entryConfig(docs, 'agent-preset-registry')?.selectedDefault) ?? 'standard',
    defaultModel: provider && model ? provider + ' / ' + model : 'default',
    permissionPreset: string(entryConfig(docs, 'permission')?.defaultPreset) ?? 'workspace-write',
    providers,
  };
}
