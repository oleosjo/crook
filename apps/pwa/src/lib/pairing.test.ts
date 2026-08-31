import { buildPairingUrl, encodePairingPayload } from '@crook/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { consumePairingFragment, readPairingText } from './pairing';

function fakeLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: key => void store.delete(key),
    clear: () => store.clear(),
    key: index => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
}

const paired = { baseUrl: 'http://desk:3177', token: 'sekret' };

describe('consumePairingFragment', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', fakeLocalStorage());
  });

  it('saves a scanned gateway so the next load is already connected', () => {
    const hash = new URL(buildPairingUrl('http://desk:5174', paired)).hash;
    const scrub = vi.fn();

    expect(consumePairingFragment({ hash }, scrub)).toEqual(paired);
    expect(loadConfig()).toEqual(paired);
    expect(scrub).toHaveBeenCalledOnce();
  });

  it('leaves the URL and stored config alone when there is nothing to pair', () => {
    const scrub = vi.fn();
    expect(consumePairingFragment({ hash: '#connect=nonsense' }, scrub)).toBeNull();
    expect(consumePairingFragment({ hash: '' }, scrub)).toBeNull();
    expect(scrub).not.toHaveBeenCalled();
    expect(loadConfig().token).toBe('');
  });
});

describe('readPairingText', () => {
  const url = buildPairingUrl('http://desk:5174', paired);

  it('reads a whole pairing link, which is what a scan and a paste both produce', () => {
    expect(readPairingText(url)).toEqual(paired);
  });

  it('reads a link with the whitespace a phone paste puts around it', () => {
    expect(readPairingText(`  ${url}\n`)).toEqual(paired);
  });

  it('reads a bare fragment, for a link that lost its front half', () => {
    expect(readPairingText(new URL(url).hash)).toEqual(paired);
  });

  it('reads the encoded payload on its own', () => {
    expect(readPairingText(encodePairingPayload(paired))).toEqual(paired);
  });

  it.each(['', '   ', 'https://example.com', 'hello', 'connect=not-a-payload'])(
    'refuses %o rather than pairing with nothing',
    text => {
      expect(readPairingText(text)).toBeNull();
    },
  );
});
