import { describe, expect, it, vi } from 'vitest';
import { readQrFromFile } from './qr';

/**
 * There is no canvas in this environment, so what can be checked here is the contract around the
 * decoder rather than the decoding: a file that cannot be turned into pixels has to surface as a
 * thrown error the caller can say something about, not as a silent null that reads as "no code in
 * that photo".
 */
describe('readQrFromFile', () => {
  it('rejects an image the browser cannot decode', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.reject(new Error('not an image'))),
    );
    await expect(readQrFromFile(new Blob(['nonsense']))).rejects.toThrow();
    vi.unstubAllGlobals();
  });
});
