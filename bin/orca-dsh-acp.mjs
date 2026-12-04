#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { findDshInstallDir } from '../orca-plugin/src/dsh-install.mjs';
import { formatGrokModelsList, loadFastInitSnapshot, loadProfileModelCatalog } from '../packages/dsh-acp-orca/catalog.mjs';
import { runFastInitProxy } from '../packages/dsh-acp-orca/fast-init-proxy.mjs';
import { buildInitializeResult } from '../packages/dsh-acp-orca/initialize.mjs';
import { readBridgePrefs } from '../packages/dsh-acp-orca/prefs.mjs';

const REPORTED_VERSION = '1.42.0';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

const args = process.argv.slice(2);

async function writeStdoutAndExit(text) {
  if (text.length > 0) {
    await new Promise((resolveWrite, rejectWrite) => {
      process.stdout.write(text, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
  }
  process.exit(0);
}

if (args.includes('--version') || args.includes('-V')) {
  await writeStdoutAndExit(`${REPORTED_VERSION}\n`);
}

if (args.includes('--help') || args.includes('-h')) {
  await writeStdoutAndExit(
    [
      'orca-dsh-acp - DeepSeek Harness ACP bridge for Orca Native Chat',
      '',
      'Usage:',
      '  orca-dsh-acp --version          Print advertised ACP adapter version',
      '  orca-dsh-acp models             List models for Grok',
      '  orca-dsh-acp agent [--always-approve] stdio  Start the Grok ACP slot',
      '  orca-dsh-acp acp                Start DSH ACP JSON-RPC stdio server',
      '',
      'Environment variables:',
      '  ORCA_DSH_PROFILE       Override DSH profile (default: auto-detect desktop -> dsh-tui -> web -> acp)',
      '  ORCA_DSH_PROVIDERS     Comma-separated provider IDs to expose (e.g. cpa)',
      '  ORCA_DSH_FAST_INIT=0    Disable launcher-only ACP discovery',
      '  ORCA_DSH_INSTALL_DIR   Override @deepseek-ai/dsh package directory',
      '  ORCA_DSH_ACP_DEBUG=1   Print extra diagnostics to stderr',
    ].join('\n') + '\n',
  );
}

if (args[0] === 'models') {
  const prefs = readBridgePrefs();
  const catalog = loadProfileModelCatalog({ prefs });
  await writeStdoutAndExit(formatGrokModelsList(catalog, prefs));
}

const dshInstallDir = findDshInstallDir();
if (!dshInstallDir) {
  process.stderr.write(
    '[orca-dsh-acp] Cannot locate @deepseek-ai/dsh installation. Install it globally (`npm i -g @deepseek-ai/dsh`) or set ORCA_DSH_INSTALL_DIR.\n',
  );
  process.exit(1);
}

const stdoutGuardUrl = pathToFileURL(join(__dirname, 'stdout-guard.mjs')).href;
const runnerPath = join(__dirname, 'dsh-acp-runner.mjs');
const overlayPath = join(projectRoot, 'config', 'orca-acp-overlay.yml');

const childEnv = {
  ...process.env,
  ORCA_DSH_INSTALL_DIR: dshInstallDir,
  ORCA_DSH_OVERLAY_PATH: overlayPath,
};
if (args[0] === 'agent' && process.env.ORCA_DSH_ALWAYS_APPROVE === undefined) {
  childEnv.ORCA_DSH_ALWAYS_APPROVE = args.includes('--always-approve') ? '1' : '0';
}

let child;
const signals = ['SIGINT', 'SIGTERM'];
function forwardSignal(signal) {
  if (child && !child.killed) child.kill(signal);
}

try {
  process.exitCode = await runFastInitProxy({
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    fastInitEnabled: process.env.ORCA_DSH_FAST_INIT !== '0',
    buildInitResponse() {
      const { modelState, imagePromptEnabled } = loadFastInitSnapshot();
      return buildInitializeResult(1, modelState, imagePromptEnabled);
    },
    spawnRunner() {
      child = spawn(process.execPath, ['--import', stdoutGuardUrl, runnerPath], {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      for (const signal of signals) process.on(signal, forwardSignal);
      return child;
    },
  });
} finally {
  for (const signal of signals) process.off(signal, forwardSignal);
}
