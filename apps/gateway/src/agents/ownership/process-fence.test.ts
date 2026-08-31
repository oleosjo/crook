import { describe, expect, it } from 'vitest';
import {
  FakeHerdrTransferClient,
  FakeLeaseAuthorizer,
  FakeProcfs,
  fakeAuthorization,
  putShellInForeground,
} from './fake-herdr';
import {
  bypassesPermissions,
  captureNativeProcessFence,
  detectUnexpectedNativeProcess,
  parseProcStatStartTime,
  revalidateNativeProcessFence,
  sessionMatchesBinding,
} from './process-fence';

describe('matching a binding against the sessions Herdr reports', () => {
  it('matches a real session id both sides agree on', () => {
    expect(sessionMatchesBinding('native-1', 'native-1', 'native-1')).toBe(true);
  });

  // Herdr resolves no session for an OpenCode pane, ever. Insisting on an id here is what withdrew
  // the take-control button from every OpenCode agent — including, after the return handoff started
  // preserving real session ids, one Crook had been driving minutes earlier.
  it('matches whatever the binding holds when Herdr reports nothing at all', () => {
    expect(sessionMatchesBinding('unresumable:pane-1', null, null)).toBe(true);
    expect(sessionMatchesBinding('opencode-session-1', null, null)).toBe(true);
  });

  it('still rejects a session Herdr names that disagrees', () => {
    expect(sessionMatchesBinding('native-1', 'native-2', 'native-2')).toBe(false);
    expect(sessionMatchesBinding('unresumable:pane-1', 'native-2', 'native-2')).toBe(false);
    expect(sessionMatchesBinding('native-1', 'native-1', null)).toBe(false);
  });
});

function setup() {
  const client = new FakeHerdrTransferClient();
  const authorizer = new FakeLeaseAuthorizer();
  const procfs = new FakeProcfs();
  procfs.starts.set(200, '9001');
  return { client, authorizer, procfs, authorization: fakeAuthorization() };
}

describe('native process fences', () => {
  it('parses the start time after a parenthesized proc command', () => {
    const fields = ['S', ...Array.from({ length: 18 }, (_, index) => String(index + 1)), '424242'];
    expect(parseProcStatStartTime(`200 (command with ) spaces) ${fields.join(' ')}`)).toBe(
      '424242',
    );
    expect(parseProcStatStartTime('malformed')).toBeNull();
  });

  it('captures all identity fields only for an idle resumable process', async () => {
    const state = setup();
    const result = await captureNativeProcessFence({
      ...state,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        pid: 200,
        processStartTime: '9001',
        processGroupId: 200,
        shellPid: 100,
        argv: ['claude', '--resume', 'session-1'],
        bypassPermissions: false,
      },
    });
    expect(state.client.calls.map(call => call.method).sort()).toEqual([
      'agent.get',
      'pane.get',
      'pane.process_info',
    ]);
  });

  it('reads a bypassing native CLI off the argv it was fenced by', async () => {
    const state = setup();
    const process = state.client.processInfo.foreground_processes?.[0];
    if (process)
      process.argv = ['claude', '--resume', 'session-1', '--dangerously-skip-permissions'];

    const result = await captureNativeProcessFence({
      ...state,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({ ok: true, value: { bypassPermissions: true } });
  });

  it('recognises every form of a bypassed Claude command line, and nothing else', () => {
    expect(bypassesPermissions('claude', ['claude', '--dangerously-skip-permissions'])).toBe(true);
    expect(
      bypassesPermissions('claude', ['claude', '--permission-mode', 'bypassPermissions']),
    ).toBe(true);
    expect(bypassesPermissions('claude', ['claude', '--permission-mode=bypassPermissions'])).toBe(
      true,
    );
    // Enabling the option is not the same as taking it, and a different mode still prompts.
    expect(bypassesPermissions('claude', ['claude', '--allow-dangerously-skip-permissions'])).toBe(
      false,
    );
    expect(bypassesPermissions('claude', ['claude', '--permission-mode', 'acceptEdits'])).toBe(
      false,
    );
    // OpenCode has no such flag, so its argv is never read for one.
    expect(bypassesPermissions('opencode', ['opencode', '--dangerously-skip-permissions'])).toBe(
      false,
    );
  });

  it('captures OpenCode using the same provider-neutral fence', async () => {
    const state = setup();
    state.client.pane.agent = 'opencode';
    state.client.agent.agent = 'opencode';
    if (state.client.pane.agent_session) state.client.pane.agent_session.agent = 'opencode';
    if (state.client.agent.agent_session) state.client.agent.agent_session.agent = 'opencode';
    const process = state.client.processInfo.foreground_processes?.[0];
    if (process) {
      process.name = 'opencode';
      process.argv = ['opencode', '--session', 'session-1'];
      process.argv0 = 'opencode';
    }

    const result = await captureNativeProcessFence({
      ...state,
      provider: 'opencode',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({ ok: true, value: { provider: 'opencode', pid: 200 } });
  });

  it('rejects locally unverifiable processes without mutation', async () => {
    const unverifiable = setup();
    unverifiable.procfs.starts.clear();
    const unverifiableResult = await captureNativeProcessFence({
      ...unverifiable,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(unverifiableResult).toMatchObject({
      ok: false,
      disposition: 'rejected',
      diagnostic: { code: 'process_identity_unavailable' },
    });
    expect(unverifiable.client.count('pane.send_keys')).toBe(0);
  });

  it('captures an agent resting in done, which is where a finished turn leaves it', async () => {
    // Claude Code settles in `done` after every turn and stays there. Demanding `idle` rejected the
    // most ordinary transfer there is with "The native agent is not idle" against an agent that
    // plainly was, and `readiness` had already waved the same agent through on `idle` or `done`.
    for (const [paneStatus, agentStatus] of [
      ['done', 'done'],
      ['done', 'idle'],
      ['idle', 'done'],
    ] as const) {
      const state = setup();
      state.client.pane.agent_status = paneStatus;
      state.client.agent.agent_status = agentStatus;
      const result = await captureNativeProcessFence({
        ...state,
        provider: 'claude',
        nativeSessionId: 'session-1',
        cwd: '/workspace',
      });

      expect(result).toMatchObject({ ok: true, value: { pid: 200 } });
    }
  });

  it('accepts a blocked agent, which is waiting rather than mid-turn', async () => {
    // An agent sitting on a permission prompt is one of the strongest reasons to reach for the
    // phone. The stop sequence answers that prompt the way walking away from the desk would, so
    // the transfer costs the blocked turn — not work in progress.
    const state = setup();
    state.client.pane.agent_status = 'blocked';
    state.client.agent.agent_status = 'blocked';
    const result = await captureNativeProcessFence({
      ...state,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({ ok: true, value: { pid: 200 } });
  });

  // The fence is about identity, not activity. It used to refuse a working agent, which meant the
  // phone could only take control at a turn boundary it had to observe correctly first — three
  // components reading Herdr at three different instants to decide whether a button existed. A
  // working agent is now captured like any other and stopped by the handoff's own stop sequence.
  it('captures an agent whatever it is doing, including mid-turn', async () => {
    for (const status of ['working', 'unknown'] as const) {
      const state = setup();
      state.client.pane.agent_status = status;
      state.client.agent.agent_status = status;
      const result = await captureNativeProcessFence({
        ...state,
        provider: 'claude',
        nativeSessionId: 'session-1',
        cwd: '/workspace',
      });

      expect(result).toMatchObject({ ok: true, value: { pid: 200 } });
      // Capturing is still only observation: nothing is sent to the pane until the stop runs.
      expect(state.client.count('pane.send_keys')).toBe(0);
    }
  });

  it('fails closed on pane, terminal, cwd, and process ambiguity', async () => {
    const cases = [
      (state: ReturnType<typeof setup>) => {
        state.client.pane.pane_id = 'moved-pane';
      },
      (state: ReturnType<typeof setup>) => {
        state.client.agent.terminal_id = 'restored-terminal';
      },
      (state: ReturnType<typeof setup>) => {
        const process = state.client.processInfo.foreground_processes?.[0];
        if (process) process.cwd = '/other';
      },
      (state: ReturnType<typeof setup>) => {
        const process = state.client.processInfo.foreground_processes?.[0];
        if (process) state.client.processInfo.foreground_processes?.push({ ...process, pid: 201 });
      },
    ];
    const expectedCodes = ['pane_moved', 'terminal_replaced', 'cwd_mismatch', 'process_ambiguous'];

    for (const [index, mutate] of cases.entries()) {
      const state = setup();
      mutate?.(state);
      const result = await captureNativeProcessFence({
        ...state,
        provider: 'claude',
        nativeSessionId: 'session-1',
        cwd: '/workspace',
      });
      expect(result).toMatchObject({
        ok: false,
        disposition: 'recovery_required',
        diagnostic: { code: expectedCodes[index] },
      });
    }
  });

  it('detects PID reuse during immediate pre-mutation revalidation', async () => {
    const state = setup();
    const captured = await captureNativeProcessFence({
      ...state,
      provider: 'claude',
      nativeSessionId: 'session-1',
      cwd: '/workspace',
    });
    if (!captured.ok) throw new Error('fixture capture failed');
    state.procfs.starts.set(200, 'new-start');

    const result = await revalidateNativeProcessFence({
      ...state,
      fence: captured.value,
    });

    expect(result).toMatchObject({
      ok: false,
      disposition: 'recovery_required',
      diagnostic: { code: 'pid_reused' },
    });
  });

  it('detects a Herdr-restored native process while Crook owns the conversation', async () => {
    const state = setup();
    const result = await detectUnexpectedNativeProcess({
      client: state.client,
      authorizer: state.authorizer,
      authorization: fakeAuthorization('CROOK_OWNED'),
      provider: 'claude',
    });

    expect(result).toMatchObject({
      ok: false,
      disposition: 'recovery_required',
      diagnostic: { code: 'split_brain_detected', details: { pids: [200] } },
    });
  });

  it('does not mistake the standby CLI for the native provider it replaced', async () => {
    const state = setup();
    state.client.processInfo.foreground_processes = [
      {
        pid: 300,
        name: 'node',
        argv0: '/usr/bin/node',
        argv: [
          '/usr/bin/node',
          '/app/node_modules/@crook/standby/dist/cli.js',
          '--socket',
          '/run/standby.sock',
          '--provider',
          'claude',
        ],
        cwd: '/workspace',
      },
    ];

    const result = await detectUnexpectedNativeProcess({
      client: state.client,
      authorizer: state.authorizer,
      authorization: fakeAuthorization('CROOK_OWNED'),
      provider: 'claude',
    });

    expect(result).toMatchObject({ ok: true, value: { clear: true } });
  });

  it('clears the split brain check without requiring Herdr to know of an agent', async () => {
    const state = setup();
    putShellInForeground(state.client);

    const result = await detectUnexpectedNativeProcess({
      client: state.client,
      authorizer: state.authorizer,
      authorization: fakeAuthorization('CROOK_OWNED'),
      provider: 'claude',
    });

    expect(result).toMatchObject({ ok: true, value: { clear: true } });
    // Crook owns the pane, so Herdr has dropped its agent entry. Asking for one would fail and be
    // reported as an observation failure against a perfectly healthy conversation.
    expect(state.client.count('agent.get')).toBe(0);
  });

  it('captures a pane-keyed binding whose provider reports no session to Herdr', async () => {
    // Herdr resolves no session for an OpenCode pane, so the binding is keyed by the pane and
    // demanding an id here rejected every take-control of an OpenCode agent.
    const state = setup();
    state.client.pane.agent = 'opencode';
    state.client.agent.agent = 'opencode';
    state.client.pane.agent_session = null;
    state.client.agent.agent_session = null;
    state.client.processInfo.foreground_processes = [
      {
        pid: 200,
        name: 'opencode',
        argv0: 'opencode',
        argv: ['opencode'],
        cwd: '/workspace',
      },
    ];

    const result = await captureNativeProcessFence({
      ...state,
      provider: 'opencode',
      nativeSessionId: 'unresumable:pane-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({ ok: true, value: { pid: 200, shellPid: 100 } });
  });

  it('rejects a pane-keyed binding once Herdr does resolve a session there', async () => {
    const state = setup();

    const result = await captureNativeProcessFence({
      ...state,
      provider: 'claude',
      nativeSessionId: 'unresumable:pane-1',
      cwd: '/workspace',
    });

    expect(result).toMatchObject({
      ok: false,
      disposition: 'recovery_required',
      diagnostic: { code: 'session_mismatch' },
    });
  });
});
