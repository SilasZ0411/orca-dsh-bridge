import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function resolveDshHomeDir() {
  const envHome = process.env.DSH_HOME?.trim();
  return envHome ? resolve(envHome) : join(homedir(), '.dsh');
}

export function resolveBridgePrefsPath() {
  const override = process.env.ORCA_DSH_PREFS_PATH?.trim();
  return override ? resolve(override) : join(resolveDshHomeDir(), 'orca-bridge-prefs.json');
}

export function isKiloDialect() {
  const slot = process.env.ORCA_DSH_SLOT?.trim().toLowerCase();
  if (slot === 'kilo') return true;
  if (slot === 'goose') return false;
  return process.env.KILO_ENABLE_QUESTION_TOOL !== undefined;
}

function emptyPrefs() {
  return {
    version: 1,
    launchSlot: 'goose',
    visibleProviders: null,
    defaultSelection: null,
  };
}

export function readBridgePrefs() {
  const prefsPath = resolveBridgePrefsPath();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(prefsPath, 'utf8'));
  } catch {
    return emptyPrefs();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyPrefs();
  }

  const launchSlot = parsed.launchSlot === 'kilo' ? 'kilo' : 'goose';

  let visibleProviders = null;
  if (Array.isArray(parsed.visibleProviders)) {
    const seen = new Set();
    const cleaned = [];
    for (const entry of parsed.visibleProviders) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
    if (cleaned.length > 0) {
      visibleProviders = cleaned;
    }
  }

  let defaultSelection = null;
  const rawSel = parsed.defaultSelection;
  if (rawSel && typeof rawSel === 'object' && !Array.isArray(rawSel)) {
    const provider = typeof rawSel.provider === 'string' ? rawSel.provider.trim() : '';
    const model = typeof rawSel.model === 'string' ? rawSel.model.trim() : '';
    const reasoningEffort = typeof rawSel.reasoningEffort === 'string' ? rawSel.reasoningEffort.trim() : '';
    if (provider && model) {
      defaultSelection = {
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    }
  }

  return {
    version: 1,
    launchSlot,
    visibleProviders,
    defaultSelection,
  };
}

export function resolveVisibleProviderFilter(prefs = readBridgePrefs()) {
  const rawEnv = process.env.ORCA_DSH_PROVIDERS?.trim();
  if (rawEnv) {
    const ids = rawEnv
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (ids.length > 0) {
      return new Set(ids);
    }
  }
  if (Array.isArray(prefs?.visibleProviders) && prefs.visibleProviders.length > 0) {
    return new Set(prefs.visibleProviders);
  }
  return null;
}
