import { Writable } from 'node:stream';
import { format } from 'node:util';

const ACP_STDOUT_SYMBOL = Symbol.for('orca.dsh.acp.stdout');

// Capture raw stdout writer before any DSH bundle or third-party plugin executes.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);

const acpOutputStream = new Writable({
  write(chunk, encoding, callback) {
    try {
      rawStdoutWrite(chunk, encoding, callback);
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  },
});

globalThis[ACP_STDOUT_SYMBOL] = Writable.toWeb(acpOutputStream);

const stderrLog = (...args) => {
  process.stderr.write(`${format(...args)}\n`);
};

// Redirect accidental stdout noise from DSH plugins to stderr so JSON-RPC framing stays intact.
process.stdout.write = (chunk, encoding, callback) => {
  return process.stderr.write(chunk, encoding, callback);
};

console.log = stderrLog;
console.info = stderrLog;
console.debug = stderrLog;
