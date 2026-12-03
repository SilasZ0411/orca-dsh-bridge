import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

function fail(message, error) {
  const detail = error ? `: ${error instanceof Error ? error.stack || error.message : String(error)}` : '';
  process.stderr.write(`[orca-dsh-acp] ${message}${detail}\n`);
  process.exit(1);
}

const dshRoot = process.env.ORCA_DSH_INSTALL_DIR;
if (!dshRoot) {
  fail('ORCA_DSH_INSTALL_DIR is not set');
}

const overlayPath = process.env.ORCA_DSH_OVERLAY_PATH || join(projectRoot, 'config', 'orca-acp-overlay.yml');

async function resolveProfileName(dshHome) {
  const explicit = process.env.ORCA_DSH_PROFILE?.trim();
  if (explicit) return explicit;
  const profilesDir = join(dshHome, 'profiles');
  for (const candidate of ['desktop', 'dsh-tui', 'web', 'acp']) {
    if (existsSync(join(profilesDir, candidate, 'package.json'))) {
      return candidate;
    }
  }
  return 'acp';
}

async function main() {
  const dshPkgJson = join(dshRoot, 'package.json');
  const requireFromDsh = createRequire(dshPkgJson);

  const profileBootEntry = pathToFileURL(join(dshRoot, 'lib', 'profile-boot.js')).href;
  const appBootEntry = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-app-boot')).href;
  const homePathsEntry = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-home-paths')).href;

  const [{ runProfile }, { loadLayeredEnv, StartupError }, { resolveDshHome }] = await Promise.all([
    import(profileBootEntry),
    import(appBootEntry),
    import(homePathsEntry),
  ]);

  const dshHome = resolveDshHome();
  const profile = await resolveProfileName(dshHome);

  if (process.env.ORCA_DSH_ACP_DEBUG === '1') {
    process.stderr.write(`[orca-dsh-acp] booting profile=${profile} dshHome=${dshHome}\n`);
  }

  try {
    await runProfile({
      environment: loadLayeredEnv('dsh'),
      profile,
      patchFiles: [overlayPath],
      args: [],
    });
  } catch (error) {
    if (error instanceof StartupError) {
      fail(`failed to start DSH profile "${profile}" (${error.message})`);
    }
    throw error;
  }
}

main().catch((error) => {
  fail('fatal error starting DSH ACP runner', error);
});
