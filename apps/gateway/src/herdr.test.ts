import type { SessionSnapshot } from '@crook/shared';
import { describe, expect, it } from 'vitest';
import { nativeSessions, unresumableSessionId } from './herdr.ts';

describe('generic Herdr discovery', () => {
  it('discovers resumable Claude/OpenCode sessions and suppresses standby reports', () => {
    const snapshot = fixture();
    const nativePane = snapshot.panes[0];
    const nativeAgent = snapshot.agents[0];
    if (!nativePane || !nativeAgent) throw new Error('fixture is incomplete');
    snapshot.panes.push({
      ...nativePane,
      pane_id: 'standby-pane',
      terminal_id: 'standby-terminal',
      agent_session: {
        agent: 'claude',
        kind: 'id',
        source: 'crook:standby',
        value: 'native-standby',
      },
    });
    snapshot.agents.push({
      ...nativeAgent,
      pane_id: 'standby-pane',
      terminal_id: 'standby-terminal',
      agent_session: {
        agent: 'claude',
        kind: 'id',
        source: 'crook:standby',
        value: 'native-standby',
      },
    });

    expect(nativeSessions(snapshot)).toEqual([
      expect.objectContaining({
        provider: 'claude',
        nativeSessionId: 'native-1',
        paneId: 'pane-1',
        cwd: '/workspace',
      }),
    ]);
  });

  it('still discovers an agent whose pane and agent session identities disagree', () => {
    const snapshot = fixture();
    if (snapshot.agents[0]?.agent_session) snapshot.agents[0].agent_session.value = 'other';
    expect(nativeSessions(snapshot)).toEqual([
      expect.objectContaining({
        provider: 'claude',
        nativeSessionId: unresumableSessionId('pane-1'),
        paneId: 'pane-1',
      }),
    ]);
  });

  it('never discovers an agent in the gateway’s own pane', () => {
    const snapshot = fixture();
    const previous = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = 'pane-1';
    try {
      expect(nativeSessions(snapshot)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = previous;
    }
  });

  it('discovers an agent Herdr has not resolved a session for', () => {
    const snapshot = fixture();
    const pane = snapshot.panes[0];
    const agent = snapshot.agents[0];
    if (!pane || !agent) throw new Error('fixture is incomplete');
    pane.agent = 'opencode';
    agent.agent = 'opencode';
    pane.agent_session = null;
    agent.agent_session = null;

    expect(nativeSessions(snapshot)).toEqual([
      expect.objectContaining({
        provider: 'opencode',
        nativeSessionId: unresumableSessionId('pane-1'),
        paneId: 'pane-1',
        cwd: '/workspace',
      }),
    ]);
  });
});

function fixture(): SessionSnapshot {
  const pane = {
    agent: 'claude',
    agent_session: {
      agent: 'claude',
      kind: 'id' as const,
      source: 'herdr:claude',
      value: 'native-1',
    },
    agent_status: 'idle' as const,
    cwd: '/workspace',
    focused: true,
    foreground_cwd: '/workspace',
    pane_id: 'pane-1',
    revision: 1,
    scroll: null,
    tab_id: 'tab-1',
    terminal_id: 'terminal-1',
    terminal_title: 'Claude',
    terminal_title_stripped: 'Claude',
    workspace_id: 'workspace-1',
  };
  return {
    version: '0.7.5',
    protocol: 17,
    workspaces: [],
    tabs: [],
    panes: [pane],
    layouts: [],
    agents: [
      {
        ...pane,
        agent_session: pane.agent_session ? { ...pane.agent_session } : null,
        display_agent: 'Claude',
        interactive_ready: true,
        launch_pending: false,
        name: 'claude-pane-1',
        state_change_seq: 1,
        state_labels: {},
      },
    ],
    focused_workspace_id: 'workspace-1',
    focused_tab_id: 'tab-1',
    focused_pane_id: 'pane-1',
  };
}
