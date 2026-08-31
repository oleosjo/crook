import { HerdrSocketClient } from '@crook/shared/node';

export const herdr = new HerdrSocketClient({
  requestTimeoutMs: 30_000,
});
