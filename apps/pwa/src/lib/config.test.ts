import { describe, expect, it } from 'vitest';
import { transportBaseUrl } from './config';

describe('transportBaseUrl', () => {
  it('uses the page origin for a same-host development gateway', () => {
    expect(transportBaseUrl('http://desk:3177/', 'http://desk:5173', true)).toBe(
      'http://desk:5173',
    );
  });

  it('preserves remote and production gateway URLs', () => {
    expect(transportBaseUrl('http://192.168.1.10:3177', 'http://desk:5173', true)).toBe(
      'http://192.168.1.10:3177',
    );
    expect(transportBaseUrl('http://desk:3177', 'https://crook.example.com', false)).toBe(
      'http://desk:3177',
    );
  });
});
