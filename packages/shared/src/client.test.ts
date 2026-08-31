import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HerdrSocketClient, resolveHerdrSession, resolveHerdrSocketPath } from './client';
import type { Subscription } from './protocol';

const sockets: string[] = [];

afterEach(async () => {
  await Promise.all(sockets.splice(0).map(path => rm(path, { force: true })));
});

describe('HerdrSocketClient', () => {
  // Herdr answers one events.subscribe per connection and silently stops streaming after a second
  // one, so a widened subscription set has to arrive on a socket of its own.
  it('reconnects to send changed subscriptions rather than resubscribing in place', async () => {
    const socketPath = `/tmp/opencode/herdr-client-${randomUUID()}.sock`;
    sockets.push(socketPath);
    const requests: { id: string; params: { subscriptions: Subscription[] } }[] = [];
    let connections = 0;
    let closed = 0;
    const server = createServer(socket => {
      connections += 1;
      socket.on('close', () => {
        closed += 1;
      });
      let buffer = '';
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line) continue;
          const request = JSON.parse(line) as (typeof requests)[number];
          requests.push(request);
          socket.write(
            `${JSON.stringify({ id: request.id, result: { type: 'subscription_started' } })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const client = new HerdrSocketClient({ socketPath });

    await client.subscribe([{ type: 'pane.created' }]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await client.subscribe([
      { type: 'pane.created' },
      { type: 'pane.agent_status_changed', pane_id: 'pane-1' },
    ]);
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    expect(connections).toBe(2);
    await vi.waitFor(() => expect(closed).toBe(1));
    expect(requests[1]?.params.subscriptions).toEqual([
      { type: 'pane.created' },
      { type: 'pane.agent_status_changed', pane_id: 'pane-1' },
    ]);
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  // Every observer that starts or stops changes the set, so this runs on every open, close,
  // transfer and discovery pass. Dropping the old socket first blinded every pane in the session
  // for the length of a reconnect, each time.
  it('keeps the old stream up until the replacement has connected', async () => {
    const socketPath = `/tmp/opencode/herdr-client-${randomUUID()}.sock`;
    sockets.push(socketPath);
    let connections = 0;
    let closed = 0;
    let closedWhenReplacementConnected: number | null = null;
    const requests: string[] = [];
    const server = createServer(socket => {
      connections += 1;
      if (connections === 2) closedWhenReplacementConnected = closed;
      socket.on('close', () => {
        closed += 1;
      });
      let buffer = '';
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line) continue;
          const request = JSON.parse(line) as { id: string };
          requests.push(request.id);
          socket.write(
            `${JSON.stringify({ id: request.id, result: { type: 'subscription_started' } })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const client = new HerdrSocketClient({ socketPath });

    await client.subscribe([{ type: 'pane.created' }]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await client.subscribe([{ type: 'pane.created' }, { type: 'pane.exited' }]);
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    expect(closedWhenReplacementConnected).toBe(0);
    await vi.waitFor(() => expect(closed).toBe(1));
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  // The connect is awaited through one serialised queue for the whole process. A failure that is
  // not reported leaves every later subscriber waiting on it with nothing to show for the wait.
  it('reports a connect that fails and still serves the next subscriber', async () => {
    const socketPath = `/tmp/opencode/herdr-client-${randomUUID()}.sock`;
    sockets.push(socketPath);
    const client = new HerdrSocketClient({ socketPath, reconnectDelayMs: 10 });

    await expect(client.subscribe([{ type: 'pane.created' }])).rejects.toThrow(/subscription/);

    const requests: string[] = [];
    const server = createServer(socket => {
      socket.on('data', chunk => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line) continue;
          const request = JSON.parse(line) as { id: string };
          requests.push(request.id);
          socket.write(
            `${JSON.stringify({ id: request.id, result: { type: 'subscription_started' } })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });

    await client.subscribe([{ type: 'pane.exited' }]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
});

const SESSIONS = join(homedir(), '.config', 'herdr', 'sessions');
const DEFAULT_SOCKET = join(homedir(), '.config', 'herdr', 'herdr.sock');
const none = () => [];

describe('resolveHerdrSocketPath', () => {
  it('follows a named session, including the one Herdr sets inside a pane', () => {
    expect(resolveHerdrSocketPath({ HERDR_SESSION: 'work' }, none)).toBe(
      join(SESSIONS, 'work', 'herdr.sock'),
    );
  });

  // The more specific statement of the two: a socket that is not where the convention puts it can
  // only be said as a path, so a path said outright beats a name.
  it('prefers an explicit socket path over a session name', () => {
    const env = { HERDR_SESSION: 'work', HERDR_SOCKET_PATH: '/run/herdr/other.sock' };
    expect(resolveHerdrSocketPath(env, none)).toBe('/run/herdr/other.sock');
  });

  it('takes the only session there is when nothing names one', () => {
    expect(resolveHerdrSocketPath({}, () => ['work'])).toBe(join(SESSIONS, 'work', 'herdr.sock'));
  });

  // No name is compiled in, so with nothing set and nothing to discover this lands on the
  // session-less socket — the same Herdr a bare `herdr` client reaches.
  it('falls back to the session-less socket rather than to a name of its own', () => {
    expect(resolveHerdrSocketPath({}, none)).toBe(DEFAULT_SOCKET);
  });

  it('will not pick between several sessions', () => {
    expect(resolveHerdrSocketPath({}, () => ['work', 'play'])).toBe(DEFAULT_SOCKET);
  });
});

describe('resolveHerdrSession', () => {
  it('reads the session back out of a conventional socket path', () => {
    const env = { HERDR_SOCKET_PATH: join(SESSIONS, 'work', 'herdr.sock') };
    expect(resolveHerdrSession(env, none)).toBe('work');
  });

  it('names nothing when a socket path names no session', () => {
    expect(resolveHerdrSession({ HERDR_SOCKET_PATH: '/run/herdr/other.sock' }, none)).toBeNull();
  });

  it('takes the name over the path when both are set', () => {
    const env = { HERDR_SESSION: 'work', HERDR_SOCKET_PATH: '/run/x/sessions/other/herdr.sock' };
    expect(resolveHerdrSession(env, none)).toBe('work');
  });

  it('names nothing when several sessions exist and none is chosen', () => {
    expect(resolveHerdrSession({}, () => ['work', 'play'])).toBeNull();
  });
});
