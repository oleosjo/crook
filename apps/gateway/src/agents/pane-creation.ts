import type { RequestParamsMap, ResultFor } from '@crook/shared';
import type { FullHerdrClient } from './ownership/herdr-clients.ts';
import { isProviderProcess, type ProviderKind } from './ownership/process-fence.ts';

type PaneCreationMethod =
  | 'session.snapshot'
  | 'tab.create'
  | 'pane.send_input'
  | 'pane.close'
  | 'pane.process_info';

export interface PaneCreationClient {
  request<TMethod extends PaneCreationMethod>(
    method: TMethod,
    params: RequestParamsMap[TMethod],
  ): Promise<ResultFor<TMethod>>;
}

export function createPaneCreationClient(client: FullHerdrClient): PaneCreationClient {
  const allowed = new Set<PaneCreationMethod>([
    'session.snapshot',
    'tab.create',
    'pane.send_input',
    'pane.close',
    'pane.process_info',
  ]);
  return {
    request(method, params) {
      if (!allowed.has(method)) throw new Error(`Pane creation method is not available: ${method}`);
      return client.request(method, params);
    },
  };
}

export class HerdrPaneCreationService {
  constructor(private readonly client: PaneCreationClient) {}

  async create(input: { cwd: string; title: string }): Promise<{
    paneId: string;
    terminalId: string;
    workspaceId: string;
  }> {
    const snapshot = (await this.client.request('session.snapshot', {})).snapshot;
    const workspaceId =
      snapshot.focused_workspace_id ??
      snapshot.workspaces.find(workspace => workspace.focused)?.workspace_id;
    if (!workspaceId) throw new Error('No focused Herdr workspace is available');
    const created = await this.client.request('tab.create', {
      workspace_id: workspaceId,
      cwd: input.cwd,
      label: input.title,
      focus: true,
    });
    return {
      paneId: created.root_pane.pane_id,
      terminalId: created.root_pane.terminal_id,
      workspaceId,
    };
  }

  async launch(paneId: string, command: string): Promise<void> {
    await this.client.request('pane.send_input', {
      pane_id: paneId,
      text: command,
      keys: ['Enter'],
    });
  }

  async close(paneId: string): Promise<void> {
    await this.client.request('pane.close', { pane_id: paneId });
  }

  /**
   * Waits until the pane's foreground process really is the CLI Crook just launched.
   *
   * Crook puts the session id on the command line itself, so the command line is the confirmation:
   * a foreground process whose executable is the provider and whose argv carries that id is the
   * process Crook asked for, with nothing to infer and nobody to ask. That is why this does not
   * consult Herdr's `agent_session` — Herdr only reports one for agents it has session support for,
   * never for OpenCode, so a confirmation built on it had to be smuggled past the providers it
   * cannot answer for.
   *
   * The wait exists because `launch` types into a fresh shell: the shell still has to read its rc
   * files and exec, and Herdr refreshes its process table on its own schedule. That is all this is
   * waiting for — seconds of shell startup, not a CLI booting far enough to announce itself to a
   * third party — so the budget is a fraction of what waiting on Herdr required.
   */
  async confirmLaunched(input: {
    paneId: string;
    provider: ProviderKind;
    /** Absent when there was no session to resume, which leaves the executable as the only claim. */
    sessionId?: string | null | undefined;
    attempts?: number | undefined;
    intervalMs?: number | undefined;
    sleep?: ((milliseconds: number) => Promise<void>) | undefined;
  }): Promise<void> {
    const attempts = input.attempts ?? 50;
    const intervalMs = input.intervalMs ?? 200;
    const sleep =
      input.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await sleep(intervalMs);
      try {
        const { process_info: processInfo } = await this.client.request('pane.process_info', {
          pane_id: input.paneId,
        });
        const matched = (processInfo.foreground_processes ?? []).some(
          process =>
            isProviderProcess(process, input.provider) &&
            (!input.sessionId ||
              (process.argv ?? []).includes(input.sessionId) ||
              (process.cmdline ?? '').includes(input.sessionId)),
        );
        if (matched) return;
      } catch {
        // A pane created moments ago can be unreadable for a poll or two. Only running out of
        // attempts is a failure.
      }
    }
    throw new Error(
      `The ${input.provider} CLI did not appear in pane ${input.paneId}${
        input.sessionId ? ` running session ${input.sessionId}` : ''
      }`,
    );
  }
}
