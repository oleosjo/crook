import type { ConnectionState, StandbyView } from './protocol.js';

export interface Renderer {
  render(view: StandbyView, connection: ConnectionState): void;
  message(text: string): void;
}

/**
 * The shepherd's crook and wordmark, in the same shape as the app's icon: a staff whose curl opens
 * to the left. Kept small on purpose — this is a placeholder in someone's terminal pane, not a
 * splash screen — and dropped entirely in a pane too narrow to hold it, since a banner that wraps
 * reads as corruption rather than branding.
 */
// A template literal rather than an array of lines, so the art stays legible in the source and the
// formatter cannot reflow it into one.
const BANNER = `╭─╮   ┏━╸┏━┓┏━┓┏━┓╻┏
╰─┤   ┃  ┣┳┛┃ ┃┃ ┃┣┻┓
  ╵   ┗━╸╹┗╸┗━┛┗━┛╹ ╹`.split('\n');
const BANNER_WIDTH = Math.max(...BANNER.map(line => line.length));

export class TerminalRenderer implements Renderer {
  constructor(
    private readonly output: NodeJS.WritableStream & { isTTY?: boolean; columns?: number },
  ) {}

  render(view: StandbyView, connection: ConnectionState): void {
    const provider = view.provider === 'claude' ? 'Claude' : 'OpenCode';
    const updated = relativeTime(view.updated_at);
    const screen = [
      ...((this.output.columns ?? 80) >= BANNER_WIDTH ? [...BANNER, ''] : []),
      // The title leads, because it is the one line that says *which* agent this pane lost. The
      // provider and directory only narrow that down, and on a machine running several Claudes in
      // the same checkout they do not narrow it down at all.
      view.title ?? `${provider} session`,
      // The provider only belongs here when the heading is the conversation's own title; without
      // one the heading already names it, and repeating it says nothing twice.
      ...[
        [view.title === null ? null : provider, view.cwd]
          .filter(value => value !== null && value !== '')
          .join(' · '),
      ].filter(line => line !== ''),
      '',
      `${title(view.status)}: ${view.activity ?? 'No recent activity'}`,
      `Updated: ${updated}`,
      `Connection: ${connection}`,
      '',
      'Controlled by Crook — read-only here until you take it back.',
      '',
      '[Enter] Transfer back to this terminal',
      '[q] Detach status view',
    ].join('\n');
    if (this.output.isTTY) this.output.write('\u001b[2J\u001b[H');
    this.output.write(`${screen}\n`);
  }

  message(text: string): void {
    this.output.write(`${text}\n`);
  }
}

function title(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function relativeTime(timestamp: string): string {
  const milliseconds = Date.now() - Date.parse(timestamp);
  if (!Number.isFinite(milliseconds)) return timestamp;
  if (milliseconds < 1_000) return 'just now';
  if (milliseconds < 60_000) return `${Math.floor(milliseconds / 1_000)}s ago`;
  if (milliseconds < 3_600_000) return `${Math.floor(milliseconds / 60_000)}m ago`;
  return `${Math.floor(milliseconds / 3_600_000)}h ago`;
}
