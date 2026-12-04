const INTERNAL_INIT_ID = '__orca_dsh_fast_init__';
const NEWLINE = Buffer.from('\n');
const EMPTY = Buffer.alloc(0);

function parseLine(line) {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch {
    return undefined;
  }
}

export function runFastInitProxy({ stdin, stdout, stderr, buildInitResponse, spawnRunner, fastInitEnabled = true }) {
  return new Promise((resolve) => {
    let state = 'discovery';
    let input = EMPTY;
    let output = EMPTY;
    let inputEnded = stdin.readableEnded === true;
    let savedInitParams;
    let child;
    const queuedChunks = [];

    function stopReadingInput() {
      stdin.off('data', onInput);
      stdin.off('end', onInputEnd);
      if (child) stdin.unpipe(child.stdin);
      stdin.pause();
    }

    function finish(code) {
      if (state === 'finished') return;
      state = 'finished';
      stopReadingInput();
      if (child) {
        child.stdout.off('data', onChildOutput);
        child.stdout.unpipe(stdout);
      }
      // The write callback runs after any preceding passthrough writes.
      stdout.write(EMPTY, (error) => resolve(error ? 1 : code));
    }

    function reportRunnerError() {
      stderr.write('[orca-dsh-acp] Failed to start or communicate with the DSH runner.\n');
      finish(1);
    }

    function startRunner() {
      try {
        child = spawnRunner();
      } catch {
        reportRunnerError();
        return false;
      }
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') reportRunnerError();
      });
      child.once('error', reportRunnerError);
      child.once('exit', stopReadingInput);
      // close happens after child stdout drains, including replies sent just before exit.
      child.once('close', (code, signal) => {
        if (state === 'finished') return;
        if (output.length) stdout.write(output);
        finish(signal || state === 'handshake' ? code || 1 : code ?? 1);
      });
      return true;
    }

    function passthrough() {
      state = 'passthrough';
      stdin.off('data', onInput);
      stdin.off('end', onInputEnd);
      child.stdout.off('data', onChildOutput);
      if (output.length) {
        stdout.write(output);
        output = EMPTY;
      }
      child.stdout.pipe(stdout, { end: false });
      for (const chunk of queuedChunks) child.stdin.write(chunk);
      queuedChunks.length = 0;
      if (input.length) {
        child.stdin.write(input);
        input = EMPTY;
      }
      if (inputEnded) child.stdin.end();
      else stdin.pipe(child.stdin);
    }

    function onChildOutput(chunk) {
      output = Buffer.concat([output, Buffer.from(chunk)]);
      let newline;
      while ((newline = output.indexOf(10)) >= 0) {
        const line = output.subarray(0, newline + 1);
        output = output.subarray(newline + 1);
        const message = parseLine(line);
        if (message?.id === INTERNAL_INIT_ID && ('result' in message || 'error' in message)) {
          passthrough();
          return;
        }
        stdout.write(line);
      }
    }

    async function discover(line, message) {
      state = 'building';
      stdin.pause();
      let result;
      if (message?.jsonrpc === '2.0' && message.method === 'initialize' && message.id !== undefined) {
        try {
          result = await buildInitResponse(message.params);
        } catch {
          // Let the runner initialize normally if the local snapshot is unavailable.
        }
      }
      if (state === 'finished') return;
      const models = result?._meta?.modelState?.availableModels;
      if (Array.isArray(models) && models.length > 0) {
        savedInitParams = message.params ?? {};
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
        state = 'initialized';
        drainInput();
        if (!inputEnded && (state === 'initialized' || state === 'handshake')) stdin.resume();
      } else {
        queuedChunks.push(line);
        if (startRunner()) passthrough();
      }
    }

    function drainInput() {
      while (state === 'discovery' || state === 'initialized') {
        const newline = input.indexOf(10);
        if (newline < 0 && (!inputEnded || input.length === 0)) break;
        const line = newline < 0 ? Buffer.concat([input, NEWLINE]) : input.subarray(0, newline + 1);
        input = newline < 0 ? EMPTY : input.subarray(newline + 1);
        if (line.toString('utf8').trim() === '') continue;
        const message = parseLine(line);
        if (state === 'discovery') {
          void discover(line, message);
          return;
        }
        queuedChunks.push(line);
        if (message?.id === undefined &&
          (message?.method === 'notifications/initialized' || message?.method === 'initialized')) continue;

        state = 'handshake';
        if (input.length) {
          queuedChunks.push(input);
          input = EMPTY;
        }
        if (startRunner()) {
          child.stdout.on('data', onChildOutput);
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: INTERNAL_INIT_ID, method: 'initialize', params: savedInitParams,
          }) + '\n');
        }
      }
      if (inputEnded && (state === 'discovery' || state === 'initialized')) finish(0);
    }

    function onInput(chunk) {
      if (state === 'handshake') {
        queuedChunks.push(Buffer.from(chunk));
        return;
      }
      input = Buffer.concat([input, Buffer.from(chunk)]);
      drainInput();
    }

    function onInputEnd() {
      inputEnded = true;
      drainInput();
    }

    if (!fastInitEnabled) {
      if (startRunner()) passthrough();
    } else {
      stdin.on('data', onInput);
      stdin.on('end', onInputEnd);
      if (inputEnded) drainInput();
    }
  });
}
