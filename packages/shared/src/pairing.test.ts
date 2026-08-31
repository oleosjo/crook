import { describe, expect, it } from 'vitest';
import {
  buildPairingUrl,
  decodePairingPayload,
  encodePairingPayload,
  readPairingFragment,
} from './pairing';

const payload = { baseUrl: 'http://desk:3177', token: 'sekret-öäü/+=' };

describe('pairing payloads', () => {
  it('round-trips a payload through the encoding', () => {
    expect(decodePairingPayload(encodePairingPayload(payload))).toEqual(payload);
  });

  it('encodes url-safely, so nothing needs escaping in a QR', () => {
    expect(encodePairingPayload(payload)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('rejects garbage rather than half-applying it', () => {
    expect(decodePairingPayload('not-base64!!')).toBeNull();
    expect(decodePairingPayload(btoa('{"v":1}'))).toBeNull();
    expect(decodePairingPayload(btoa('{"v":99,"u":"http://x","t":"y"}'))).toBeNull();
    expect(decodePairingPayload(btoa('{"v":1,"u":" ","t":"y"}'))).toBeNull();
  });
});

describe('pairing urls', () => {
  it('carries the payload in the fragment, never the query string', () => {
    const url = new URL(buildPairingUrl('http://desk:5174', payload));
    expect(url.search).toBe('');
    expect(readPairingFragment(url.hash)).toEqual(payload);
  });

  it('ignores a fragment that is not a pairing payload', () => {
    expect(readPairingFragment('')).toBeNull();
    expect(readPairingFragment('#somewhere-else')).toBeNull();
    expect(readPairingFragment('#connect=nonsense')).toBeNull();
  });
});
