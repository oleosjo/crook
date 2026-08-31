const STORAGE_KEY = 'herdr.dev.diagnostics';

/**
 * Opt-in developer overlay. It only reveals gateway diagnostics for a human to read; no
 * conversation behavior depends on it.
 */
export function loadDiagnosticsEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveDiagnosticsEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(STORAGE_KEY, '1');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // A device that refuses storage simply forgets the preference.
  }
}
