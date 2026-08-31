import type {
  AgentInfo,
  HerdrMethod,
  PaneInfo,
  PaneProcessInfo,
  RequestParamsMap,
  ResultFor,
} from '@crook/shared';
import type { PaneCreationClient } from '../pane-creation.ts';
import type { HerdrTransferClient } from './herdr-clients.ts';
import type { LeaseAuthorizer, ProcfsReader, TransferAuthorization } from './process-fence.ts';

/**
 * What Herdr reports for every pane the test has not said anything else about.
 *
 * `processInfo` stays a single object because most tests only ever have one pane. A test that
 * creates a second one — every return handoff does now — describes it with {@link
 * FakeHerdrTransferClient.setProcessInfo} instead.
 */
export class FakeHerdrTransferClient implements HerdrTransferClient {
  pane = fakePane();
  agent = fakeAgent();
  processInfo = fakeProcessInfo();
  readonly calls: Array<{ method: HerdrMethod; params: unknown }> = [];
  beforeRequest: ((method: HerdrMethod) => void | Promise<void>) | null = null;
  private readonly perPane = new Map<
    string,
    { info: PaneProcessInfo; afterPolls: number; polls: number }
  >();

  /**
   * Describes one pane's foreground processes, optionally only after `afterPolls` reads.
   *
   * The delay is the point of the option: a command typed into a fresh shell is not running yet,
   * and the pane answers with nothing but its shell until it is.
   */
  setProcessInfo(paneId: string, info: PaneProcessInfo, afterPolls = 0): void {
    this.perPane.set(paneId, { info, afterPolls, polls: 0 });
  }

  processInfoFor(paneId: string): PaneProcessInfo {
    const scheduled = this.perPane.get(paneId);
    if (!scheduled) return this.processInfo;
    scheduled.polls += 1;
    return scheduled.polls > scheduled.afterPolls ? scheduled.info : shellOnlyProcessInfo(paneId);
  }

  async request<TMethod extends Parameters<HerdrTransferClient['request']>[0]>(
    method: TMethod,
    params: RequestParamsMap[TMethod],
  ): Promise<ResultFor<TMethod>> {
    await this.beforeRequest?.(method);
    this.calls.push({ method, params });
    let result: unknown;
    if (method === 'pane.get') result = { type: 'pane_info', pane: structuredClone(this.pane) };
    else if (method === 'agent.get') {
      result = { type: 'agent_info', agent: structuredClone(this.agent) };
    } else if (method === 'pane.process_info') {
      const paneId = (params as { pane_id: string }).pane_id;
      result = {
        type: 'pane_process_info',
        process_info: structuredClone(this.processInfoFor(paneId)),
      };
    } else result = { type: 'ok' };
    return result as ResultFor<TMethod>;
  }

  count(method: HerdrMethod): number {
    return this.calls.filter(call => call.method === method).length;
  }
}

/**
 * The pane-creation half of the same fake Herdr, sharing one process table with the transfer half.
 *
 * Splitting them would let a test create a pane the argv check cannot then see into, which is the
 * one thing the return handoff depends on.
 */
export class FakeHerdrPaneClient implements PaneCreationClient {
  readonly created: Array<{ cwd: string; title: string; paneId: string }> = [];
  readonly launched: Array<{ paneId: string; command: string }> = [];
  readonly closed: string[] = [];
  private nextPane = 1;

  constructor(private readonly processes: FakeHerdrTransferClient) {}

  async request<TMethod extends Parameters<PaneCreationClient['request']>[0]>(
    method: TMethod,
    params: RequestParamsMap[TMethod],
  ): Promise<ResultFor<TMethod>> {
    let result: unknown;
    if (method === 'session.snapshot') {
      result = { type: 'session_snapshot', snapshot: fakeSnapshot() };
    } else if (method === 'tab.create') {
      const input = params as { cwd?: string | null; label?: string | null };
      const paneId = `pane-created-${this.nextPane++}`;
      this.created.push({
        cwd: input.cwd ?? '',
        title: input.label ?? '',
        paneId,
      });
      result = {
        type: 'tab_created',
        tab: fakeTab(),
        root_pane: {
          ...fakePane(),
          agent: null,
          agent_session: null,
          pane_id: paneId,
          terminal_id: `terminal-${paneId}`,
        },
      };
    } else if (method === 'pane.send_input') {
      const input = params as { pane_id: string; text: string };
      this.launched.push({ paneId: input.pane_id, command: input.text });
      result = { type: 'ok' };
    } else if (method === 'pane.close') {
      this.closed.push((params as { pane_id: string }).pane_id);
      result = { type: 'ok' };
    } else if (method === 'pane.process_info') {
      const paneId = (params as { pane_id: string }).pane_id;
      result = {
        type: 'pane_process_info',
        process_info: structuredClone(this.processes.processInfoFor(paneId)),
      };
    } else result = { type: 'ok' };
    return result as ResultFor<TMethod>;
  }
}

export class FakeLeaseAuthorizer implements LeaseAuthorizer {
  authorized = true;
  readonly results: boolean[] = [];
  readonly checks: TransferAuthorization[] = [];

  async isAuthorized(authorization: TransferAuthorization): Promise<boolean> {
    this.checks.push(authorization);
    return this.results.shift() ?? this.authorized;
  }
}

export class FakeProcfs implements ProcfsReader {
  readonly starts = new Map<number, string>();

  async processStartTime(pid: number): Promise<string | null> {
    return this.starts.get(pid) ?? null;
  }
}

export function fakeAuthorization(
  expectedState: TransferAuthorization['expectedState'] = 'HERDR_DRAINING',
): TransferAuthorization {
  return {
    conversationId: 'conversation-1',
    expectedState,
    ownershipEpoch: 4,
    leaseNonce: 'lease-4',
    paneId: 'pane-1',
    terminalId: 'terminal-1',
  };
}

function fakePane(): PaneInfo {
  return {
    agent: 'claude',
    agent_session: {
      agent: 'claude',
      kind: 'id',
      source: 'herdr:claude',
      value: 'session-1',
    },
    agent_status: 'idle',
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
}

function fakeAgent(): AgentInfo {
  return {
    ...fakePane(),
    display_agent: 'Claude',
    interactive_ready: true,
    launch_pending: false,
    name: 'claude-pane-1',
    state_change_seq: 1,
    state_labels: {},
  };
}

function fakeProcessInfo(): PaneProcessInfo {
  return {
    pane_id: 'pane-1',
    foreground_process_group_id: 200,
    foreground_processes: [
      {
        pid: 200,
        name: 'claude',
        argv: ['claude', '--resume', 'session-1'],
        argv0: 'claude',
        cmdline: 'claude --resume session-1',
        cwd: '/workspace',
      },
    ],
    shell_pid: 100,
    tty: '/dev/pts/1',
  };
}

function fakeTab() {
  return {
    agent_status: 'unknown' as const,
    focused: true,
    label: 'tab',
    number: 1,
    pane_count: 1,
    tab_id: 'tab-created',
    workspace_id: 'workspace-1',
  };
}

function fakeSnapshot() {
  return {
    version: '0.8.0',
    protocol: 19,
    workspaces: [
      {
        active_tab_id: 'tab-1',
        agent_status: 'unknown' as const,
        focused: true,
        label: 'workspace',
        number: 1,
        pane_count: 1,
        tab_count: 1,
        workspace_id: 'workspace-1',
      },
    ],
    tabs: [],
    panes: [],
    layouts: [],
    agents: [],
    focused_workspace_id: 'workspace-1',
    focused_tab_id: 'tab-1',
    focused_pane_id: 'pane-1',
  };
}

/** A pane sitting at its shell: what a pane whose command has not exec'd yet reports. */
export function shellOnlyProcessInfo(paneId: string): PaneProcessInfo {
  return {
    pane_id: paneId,
    foreground_process_group_id: 100,
    foreground_processes: [{ pid: 100, name: 'bash', argv: ['bash'], cwd: '/workspace' }],
    shell_pid: 100,
    tty: '/dev/pts/1',
  };
}

/** A pane running a provider CLI on a given session, as Herdr reports it once the shell exec'd. */
export function providerProcessInfo(
  paneId: string,
  provider: 'claude' | 'opencode',
  sessionId: string | null,
): PaneProcessInfo {
  const argv = [
    `/opt/${provider}/bin/${provider}`,
    ...(sessionId ? [provider === 'claude' ? '--resume' : '--session', sessionId] : []),
  ];
  return {
    pane_id: paneId,
    foreground_process_group_id: 300,
    foreground_processes: [
      {
        pid: 300,
        name: provider,
        argv,
        argv0: provider,
        cmdline: argv.join(' '),
        cwd: '/workspace',
      },
    ],
    shell_pid: 100,
    tty: '/dev/pts/1',
  };
}

export function putShellInForeground(client: FakeHerdrTransferClient): void {
  client.processInfo = {
    pane_id: 'pane-1',
    foreground_process_group_id: 100,
    foreground_processes: [
      {
        pid: 100,
        name: 'bash',
        argv: ['bash'],
        cwd: '/workspace',
      },
    ],
    shell_pid: 100,
    tty: '/dev/pts/1',
  };
}
