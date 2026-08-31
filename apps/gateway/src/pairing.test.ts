import { readPairingFragment } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { pairingUrl, resolveGatewayOrigin, resolvePwaOrigin } from './pairing.ts';

describe('pairing origins', () => {
  it('points the phone at the PWA host, and the payload at the gateway port', () => {
    const env = { ALLOWED_HOSTS: 'desk', PORT: '3177' };
    expect(resolvePwaOrigin(env)).toBe('http://desk:5174');
    expect(resolveGatewayOrigin(env)).toBe('http://desk:3177');
  });

  it('prefers the first allowed host, since that is the name both servers accept', () => {
    expect(resolvePwaOrigin({ ALLOWED_HOSTS: 'desk, backup' })).toBe('http://desk:5174');
  });

  it('lets explicit origins win, with trailing slashes trimmed', () => {
    expect(resolvePwaOrigin({ PWA_ORIGIN: 'https://crook.example.com/' })).toBe(
      'https://crook.example.com',
    );
    expect(resolveGatewayOrigin({ GATEWAY_ORIGIN: 'https://gw.example.com/' })).toBe(
      'https://gw.example.com',
    );
  });

  it('builds a QR url the phone can decode back into a gateway config', () => {
    const url = new URL(pairingUrl('sekret', { ALLOWED_HOSTS: 'desk', PORT: '3177' }));
    expect(url.origin).toBe('http://desk:5174');
    expect(readPairingFragment(url.hash)).toEqual({
      baseUrl: 'http://desk:3177',
      token: 'sekret',
    });
  });
});
