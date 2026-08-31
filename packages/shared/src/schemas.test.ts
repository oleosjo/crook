import { describe, expect, it } from 'vitest';
import type { RequestParamsMap, ResultFor, SessionSnapshot } from './protocol';
import {
  paneProcessInfoParamsSchema,
  paneProcessInfoResultSchema,
  paneReleaseAgentParamsSchema,
  paneReportAgentParamsSchema,
  paneReportAgentSessionParamsSchema,
  paneReportMetadataParamsSchema,
  parseSnapshot,
  sessionSnapshotSchema,
  workspaceReportMetadataParamsSchema,
} from './schemas';

const snapshotFixture = {
  version: '0.7.5',
  protocol: 17,
  workspaces: [
    {
      active_tab_id: 'tab-1',
      agent_status: 'working',
      focused: true,
      label: 'crook',
      number: 1,
      pane_count: 1,
      tab_count: 1,
      workspace_id: 'workspace-1',
      tokens: { branch: 'main' },
      worktree: {
        checkout_path: '/workspace',
        is_linked_worktree: false,
        repo_key: 'crook',
        repo_name: 'crook',
        repo_root: '/workspace',
      },
    },
  ],
  tabs: [
    {
      agent_status: 'working',
      focused: true,
      label: 'main',
      number: 1,
      pane_count: 1,
      tab_id: 'tab-1',
      workspace_id: 'workspace-1',
    },
  ],
  panes: [
    {
      agent: 'claude',
      agent_session: {
        agent: 'claude',
        kind: 'id',
        source: 'herdr:claude',
        value: 'session-uuid',
      },
      agent_status: 'working',
      cwd: '/workspace',
      display_agent: 'Claude',
      focused: true,
      foreground_cwd: '/workspace/packages/shared',
      label: 'shared',
      pane_id: 'pane-1',
      revision: 8,
      scroll: {
        max_offset_from_bottom: 40,
        offset_from_bottom: 0,
        viewport_rows: 48,
      },
      state_labels: { mode: 'default' },
      tab_id: 'tab-1',
      terminal_id: 'terminal-1',
      terminal_title: 'Claude',
      terminal_title_stripped: 'Claude',
      title: 'Implement Phase 0',
      tokens: { model: 'sonnet' },
      workspace_id: 'workspace-1',
    },
  ],
  layouts: [
    {
      area: { x: 0, y: 0, width: 160, height: 48 },
      focused_pane_id: 'pane-1',
      panes: [
        {
          focused: true,
          pane_id: 'pane-1',
          rect: { x: 0, y: 0, width: 160, height: 48 },
        },
      ],
      splits: [
        {
          direction: 'right',
          id: 'split-1',
          ratio: 0.5,
          rect: { x: 0, y: 0, width: 160, height: 48 },
        },
      ],
      tab_id: 'tab-1',
      workspace_id: 'workspace-1',
      zoomed: false,
    },
  ],
  agents: [
    {
      agent: 'claude',
      agent_session: {
        agent: 'claude',
        kind: 'id',
        source: 'herdr:claude',
        value: 'session-uuid',
      },
      agent_status: 'working',
      cwd: '/workspace',
      display_agent: 'Claude',
      focused: true,
      foreground_cwd: '/workspace/packages/shared',
      interactive_ready: true,
      launch_pending: false,
      name: 'phase-zero',
      pane_id: 'pane-1',
      revision: 8,
      screen_detection_skipped: true,
      state_change_seq: 12,
      state_labels: { mode: 'default' },
      tab_id: 'tab-1',
      terminal_id: 'terminal-1',
      terminal_title: 'Claude',
      terminal_title_stripped: 'Claude',
      title: 'Implement Phase 0',
      tokens: { model: 'sonnet' },
      workspace_id: 'workspace-1',
    },
  ],
  focused_workspace_id: 'workspace-1',
  focused_tab_id: 'tab-1',
  focused_pane_id: 'pane-1',
} as const;

describe('Herdr runtime schemas', () => {
  it('preserves conversation discovery fields and layouts', () => {
    const snapshot: SessionSnapshot = parseSnapshot(snapshotFixture);

    expect(snapshot.panes[0]?.agent_session).toEqual({
      agent: 'claude',
      kind: 'id',
      source: 'herdr:claude',
      value: 'session-uuid',
    });
    expect(snapshot.panes[0]?.foreground_cwd).toBe('/workspace/packages/shared');
    expect(snapshot.panes[0]?.scroll?.viewport_rows).toBe(48);
    expect(snapshot.panes[0]?.title).toBe('Implement Phase 0');
    expect(snapshot.panes[0]?.tokens).toEqual({ model: 'sonnet' });
    expect(snapshot.agents[0]?.screen_detection_skipped).toBe(true);
    expect(snapshot.layouts[0]?.splits[0]).toMatchObject({
      id: 'split-1',
      direction: 'right',
    });
    expect(snapshot.workspaces[0]?.worktree?.repo_name).toBe('crook');
  });

  it('normalizes omitted optional Herdr fields without an unsafe cast', () => {
    const parsed = sessionSnapshotSchema.parse({
      ...snapshotFixture,
      panes: [
        {
          agent_status: 'unknown',
          focused: false,
          pane_id: 'pane-2',
          revision: 0,
          tab_id: 'tab-1',
          terminal_id: 'terminal-2',
          workspace_id: 'workspace-1',
        },
      ],
      agents: [
        {
          agent_status: 'unknown',
          focused: false,
          pane_id: 'pane-2',
          revision: 0,
          tab_id: 'tab-1',
          terminal_id: 'terminal-2',
          workspace_id: 'workspace-1',
        },
      ],
      focused_workspace_id: undefined,
      focused_tab_id: undefined,
      focused_pane_id: undefined,
    });

    expect(parsed.panes[0]).toMatchObject({
      agent: null,
      agent_session: null,
      foreground_cwd: null,
      scroll: null,
    });
    expect(parsed.agents[0]).toMatchObject({
      agent: null,
      agent_session: null,
      interactive_ready: false,
      state_change_seq: 0,
    });
    expect(parsed.focused_pane_id).toBeNull();
  });

  it('parses report methods with protocol constraints', () => {
    const agentReport: RequestParamsMap['pane.report_agent'] = paneReportAgentParamsSchema.parse({
      pane_id: 'pane-1',
      source: 'herdr:claude',
      agent: 'claude',
      state: 'working',
      message: 'Implementing Phase 1',
      seq: 5,
    });
    const sessionReport: RequestParamsMap['pane.report_agent_session'] =
      paneReportAgentSessionParamsSchema.parse({
        pane_id: 'pane-1',
        source: 'herdr:claude',
        agent: 'claude',
        agent_session_id: 'session-uuid',
        seq: 4,
      });
    const paneMetadata: RequestParamsMap['pane.report_metadata'] =
      paneReportMetadataParamsSchema.parse({
        pane_id: 'pane-1',
        source: 'crook:test',
        title: 'Testing',
        tokens: { model: 'sonnet', stale: null },
        ttl_ms: 1_000,
      });
    const workspaceMetadata: RequestParamsMap['workspace.report_metadata'] =
      workspaceReportMetadataParamsSchema.parse({
        workspace_id: 'workspace-1',
        source: 'crook:test',
        tokens: { branch: 'main' },
      });
    const agentRelease: RequestParamsMap['pane.release_agent'] = paneReleaseAgentParamsSchema.parse(
      {
        pane_id: 'pane-1',
        source: 'herdr:claude',
        agent: 'claude',
        seq: null,
      },
    );

    expect(agentReport.state).toBe('working');
    expect(sessionReport.agent_session_id).toBe('session-uuid');
    expect(paneMetadata.tokens?.stale).toBeNull();
    expect(workspaceMetadata.tokens.branch).toBe('main');
    expect(agentRelease.seq).toBeNull();
    expect(
      paneReportAgentParamsSchema.safeParse({
        pane_id: 'pane-1',
        source: 'herdr:claude',
        agent: 'claude',
        state: 'done',
      }).success,
    ).toBe(false);
    expect(
      workspaceReportMetadataParamsSchema.safeParse({
        workspace_id: 'workspace-1',
        source: 'crook:test',
        tokens: { 'invalid token key': 'value' },
      }).success,
    ).toBe(false);
  });

  it('parses pane process info params and result envelope', () => {
    const params: RequestParamsMap['pane.process_info'] = paneProcessInfoParamsSchema.parse({
      pane_id: null,
    });
    const result: ResultFor<'pane.process_info'> = paneProcessInfoResultSchema.parse({
      type: 'pane_process_info',
      process_info: {
        pane_id: 'pane-1',
        foreground_process_group_id: 42,
        foreground_processes: [
          {
            pid: 43,
            name: 'claude',
            argv: ['claude', '--resume'],
            argv0: 'claude',
            cmdline: 'claude --resume',
            cwd: '/workspace',
          },
        ],
        shell_pid: 41,
        tty: '/dev/pts/1',
      },
    });

    expect(params.pane_id).toBeNull();
    expect(result.process_info.foreground_processes?.[0]?.pid).toBe(43);
    expect(
      paneProcessInfoResultSchema.safeParse({
        type: 'pane_process_info',
        process_info: {
          pane_id: 'pane-1',
          foreground_processes: [{ pid: -1, name: 'claude' }],
        },
      }).success,
    ).toBe(false);
  });

  it('rejects the obsolete pane-list split shape', () => {
    expect(
      sessionSnapshotSchema.safeParse({
        ...snapshotFixture,
        layouts: [
          {
            ...snapshotFixture.layouts[0],
            splits: [{ direction: 'right', ratio: 0.5, panes: [] }],
          },
        ],
      }).success,
    ).toBe(false);
  });
});
