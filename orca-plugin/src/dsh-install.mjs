import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function isValidDshDir(dir) {
  return existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'lib', 'profile-boot.js'));
}

export function findDshInstallDir() {
  const nodeDir = dirname(process.execPath);
  const candidates = [
    process.env.ORCA_DSH_INSTALL_DIR?.trim(),
    process.platform === 'win32' && process.env.APPDATA
      ? join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh')
      : undefined,
    join(nodeDir, 'node_modules', '@deepseek-ai', 'dsh'),
    resolve(nodeDir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ];
  for (const dir of candidates) {
    if (dir && isValidDshDir(dir)) return resolve(dir);
  }

  try {
    const [file, args] = process.platform === 'win32'
      ? ['cmd.exe', ['/d', '/c', 'npm root -g']]
      : ['npm', ['root', '-g']];
    const globalRoot = execFileSync(file, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      windowsHide: true,
    }).trim();
    if (globalRoot) {
      const dir = join(globalRoot, '@deepseek-ai', 'dsh');
      if (isValidDshDir(dir)) return resolve(dir);
    }
  } catch {
    // The fallback is only needed for nonstandard npm prefixes.
  }
  return null;
}
