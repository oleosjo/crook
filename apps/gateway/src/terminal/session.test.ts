import { describe, expect, it } from 'vitest';
import { clientCommand, sessionName } from './session.ts';

describe('clientCommand', () => {
  it('attaches to the workspace by default', () => {
    expect(clientCommand('work', { kind: 'workspace' })).toBe('herdr --session work');
  });

  it('names no session when there is none to name', () => {
    expect(clientCommand(null, { kind: 'workspace' })).toBe('herdr');
  });

  it('attaches to one agent pane, taking the terminal from a client that outlived its socket', () => {
    expect(clientCommand('work', { kind: 'agent', paneId: 'w6:p1P' })).toBe(
      'herdr --session work agent attach w6:p1P --takeover',
    );
  });

  it('still names the session when attaching to a pane', () => {
    // Without it a bare `herdr` falls back to the `default` session, which has none of these panes
    // in it and gets a server started for it as a side effect of looking.
    expect(clientCommand(null, { kind: 'agent', paneId: 'w6:p1P' })).toBe(
      'herdr agent attach w6:p1P --takeover',
    );
  });

  it.each(['w6:p1P; rm -rf ~', 'w6 p1P', '$(id)', '', 'w6:p1P&'])(
    'refuses %o rather than escaping it',
    paneId => {
      // The id reaches here from a client, and the command it lands in runs through a shell.
      expect(() => clientCommand('work', { kind: 'agent', paneId })).toThrow(/not a pane id/);
    },
  );
});

describe('sessionName', () => {
  it('names the configured session, so the terminal reaches the same Herdr as the gateway', () => {
    expect(sessionName({ HERDR_SESSION: 'work' })).toBe('work');
  });

  it('reads the session out of an explicitly set socket path', () => {
    expect(sessionName({ HERDR_SOCKET_PATH: '/run/herdr/sessions/work/herdr.sock' })).toBe('work');
  });

  it('names nothing when a set socket path names no session', () => {
    expect(sessionName({ HERDR_SOCKET_PATH: '/run/herdr/other.sock' })).toBeNull();
  });

  // The name is interpolated into a shell command, and it comes from an environment variable.
  it.each(['work; rm -rf ~', '$(id)', 'two words'])('refuses %o rather than escaping it', name => {
    expect(sessionName({ HERDR_SESSION: name })).toBeNull();
  });
});
