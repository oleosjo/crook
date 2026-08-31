import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadHideNonAgents, saveHideNonAgents } from './preferences';

describe('hide non-agents preference', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('persists and clears the preference', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });

    expect(loadHideNonAgents()).toBe(false);
    saveHideNonAgents(true);
    expect(loadHideNonAgents()).toBe(true);
    saveHideNonAgents(false);
    expect(loadHideNonAgents()).toBe(false);
  });

  it('falls back safely when storage is unavailable', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('storage unavailable');
      },
    });

    expect(loadHideNonAgents()).toBe(false);
    expect(() => saveHideNonAgents(true)).not.toThrow();
  });
});
