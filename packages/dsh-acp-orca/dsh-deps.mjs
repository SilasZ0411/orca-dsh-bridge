import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function resolveDshRoot() {
  const explicit = process.env.ORCA_DSH_INSTALL_DIR;
  if (explicit && existsSync(join(explicit, 'package.json'))) {
    return explicit;
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    const candidate = join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh');
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  const nodeDir = dirname(process.execPath);
  for (const candidate of [
    join(nodeDir, 'node_modules', '@deepseek-ai', 'dsh'),
    resolve(nodeDir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ]) {
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  throw new Error('dsh-acp-orca: cannot locate @deepseek-ai/dsh root; set ORCA_DSH_INSTALL_DIR');
}

let cachedDepsPromise;

/**
 * Load all DSH runtime dependencies from the global @deepseek-ai/dsh installation
 * so Cordis symbols, Services, and branded types stay identical.
 */
export async function loadDshDeps() {
  if (!cachedDepsPromise) {
    cachedDepsPromise = (async () => {
      const dshRoot = resolveDshRoot();
      const requireFromDsh = createRequire(join(dshRoot, 'package.json'));
      const importFromDsh = async (specifier) => {
        const resolved = requireFromDsh.resolve(specifier);
        return import(pathToFileURL(resolved).href);
      };

      const [
        acpSdk,
        dshAgent,
        dshLlm,
        dshBrand,
        dshAttachment,
        dshMcpClient,
      ] = await Promise.all([
        importFromDsh('@agentclientprotocol/sdk'),
        importFromDsh('@deepseek-ai/dsh-agent'),
        importFromDsh('@deepseek-ai/dsh-llm'),
        importFromDsh('@deepseek-ai/dsh-brand'),
        importFromDsh('@deepseek-ai/dsh-attachment'),
        importFromDsh('@deepseek-ai/dsh-mcp-client'),
      ]);

      return {
        dshRoot,
        acpSdk,
        dshAgent,
        dshLlm,
        dshBrand,
        dshAttachment,
        dshMcpClient,
      };
    })();
  }
  return cachedDepsPromise;
}
