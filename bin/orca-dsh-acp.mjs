#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPORTED_VERSION = '1.42.0';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write(`${REPORTED_VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'orca-dsh-acp - DeepSeek Harness ACP bridge for Orca Native Chat',
      '',
      'Usage:',
      '  orca-dsh-acp --version   Print advertised ACP adapter version',
      '  orca-dsh-acp acp         Start DSH ACP JSON-RPC stdio server',
      '',
      'Environment variables:',
      '  ORCA_DSH_PROFILE       Override DSH profile (default: auto-detect desktop -> dsh-tui -> web -> acp)',
      '  ORCA_DSH_INSTALL_DIR   Override @deepseek-ai/dsh package directory',
      '  ORCA_DSH_ACP_DEBUG=1   Print extra diagnostics to stderr',
    ].join('\n') + '\n',
  );
  process.exit(0);
}

function isValidDshDir(dir) {
  return Boolean(dir && existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'lib', 'profile-boot.js')));
}

function findDshInstallDir() {
  const candidates = [];
  if (process.env.ORCA_DSH_INSTALL_DIR) {
    candidates.push(process.env.ORCA_DSH_INSTALL_DIR);
  }

  // Standard global npm layout relative to Node executable or APPDATA
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh'));
  }
  const nodeDir = dirname(process.execPath);
  candidates.push(
    join(nodeDir, 'node_modules', '@deepseek-ai', 'dsh'),
    resolve(nodeDir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  );

  for (const candidate of candidates) {
    if (isValidDshDir(candidate)) return candidate;
  }

  // Query npm root -g as dynamic fallback
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const globalRoot = execFileSync(npmBin, ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    const candidate = join(globalRoot, '@deepseek-ai', 'dsh');
    if (isValidDshDir(candidate)) return candidate;
  } catch {
    // Ignore and surface clear error below
  }

  return null;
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

const child = spawn(
  process.execPath,
  ['--import', stdoutGuardUrl, runnerPath],
  {
    cwd: process.cwd(),
    stdio: ['inherit', 'inherit', 'inherit'],
    env: {
      ...process.env,
      ORCA_DSH_INSTALL_DIR: dshInstallDir,
      ORCA_DSH_OVERLAY_PATH: overlayPath,
    },
  },
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on('error', (error) => {
  process.stderr.write(`[orca-dsh-acp] Failed to spawn runner: ${error.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
