import { describe, expect, it } from 'vitest';
import { getGatewaySecret } from './auth.ts';
import { chatRegistry } from './chat/runtime.ts';
import { routes } from './routes.ts';

describe('public gateway surface', () => {
  it('does not expose Herdr mutation, snapshot, wait, or pane-read routes', async () => {
    const headers = { Authorization: `Bearer ${getGatewaySecret()}` };
    for (const path of [
      '/api/snapshot',
      '/api/agent/wait',
      '/api/agent/keys',
      '/api/pane/read',
      '/api/pane/input',
      '/api/pane/keys',
      '/api/tab/create',
      '/api/workspace/create',
    ]) {
      const response = await routes.request(path, {
        method: path === '/api/snapshot' ? 'GET' : 'POST',
        headers,
      });
      expect(response.status, path).toBe(404);
    }
  });

  it('emits only chat protocol frames', () => {
    const frames: Array<{ type: string }> = [];
    const socket = {};
    chatRegistry.attachSocket(socket, frame => frames.push(frame));
    expect(frames.map(frame => frame.type)).toEqual(['gateway.hello', 'gateway.chat.list']);
    chatRegistry.detachSocket(socket);
  });
});
