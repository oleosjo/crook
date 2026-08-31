import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { resolveHerdrSession } from '@crook/shared/node';
import { type IPty, spawn } from 'node-pty';

/**
 * A pty the phone can attach a terminal to, and the reason Crook has one at all.
 *
 * Herdr renders a pane for the terminal it is being viewed in, so the scrape Crook shows elsewhere
 * is a photograph of a screen laid out for a desktop — it can be scaled down but not reflowed.
 * A Herdr *client* attached at the phone's own size is a different thing entirely: Herdr reflows to
 * a single column at or below `mobile_width_threshold` (64 by default), which is exactly why the
 * same session read through an ssh app on a phone looks right.
 *
 * Clients are not sized independently, which is the thing worth knowing before touching any of
 * this: Herdr keeps one pty per pane and shares it with every attached client, so the last client
 * to state a size lays out the session for all of them. Attaching narrow reflows the desktop too,
 * and it stays that way until this session ends — the desktop takes its own shape back on the next
 * redraw after this client is gone, so what holds the layout is the session living, not the socket.
 * That is the whole cost of {@link TerminalSubject}'s `agent`, and the reason a session opened for
 * a conversation has to be closed when the reader dismisses it rather than merely left alone.
 */

/** What the terminal runs. Herdr is a client of its own server, so this attaches — it does not
 *  start a second workspace, and quitting it closes the terminal with it. */
const COMMAND = 'herdr';

/**
 * What the client is a client *of*.
 *
 * `workspace` is the whole Herdr interface — sidebar, tabs, the lot — which is what someone reading
 * the standalone terminal wants, and what everything above describes.
 *
 * `agent` is one agent's pane and nothing else. `herdr agent attach` hands the client its entire
 * area over to the pane: no sidebar, no tab bar, no status line, so a phone-shaped client is a
 * phone-shaped pane with nothing spent on chrome. That makes it the honest way to show one
 * conversation's terminal, and it changes three things about the session that runs it — see
 * {@link clientCommand}, and the two notes on {@link TerminalSessionOptions.subject}.
 */
export type TerminalSubject = { kind: 'workspace' } | { kind: 'agent'; paneId: string };

/**
 * Pane ids are `w6:p1P`. This one is interpolated into a shell command and originates outside this
 * module, so anything that is not plainly a pane id is refused rather than escaped.
 */
const PANE_ID = /^[A-Za-z0-9:._-]{1,64}$/;

/**
 * The argv the child shell runs.
 *
 * `--takeover` is the part worth stopping on. Herdr allows exactly one attached client per terminal
 * and refuses the second — the desktop workspace client does not count, but another `agent attach`
 * does — so without it a phone whose previous client outlived its socket cannot get back in, and
 * the reader is told the terminal is busy by something they cannot see. With it the phone in your
 * hand wins and the loser exits saying so. Single user, one phone: the reader in front of you is
 * the one who should win.
 */
export function clientCommand(session: string | null, subject: TerminalSubject): string {
  const parts = [COMMAND];
  if (session) parts.push('--session', session);
  if (subject.kind === 'agent') {
    if (!PANE_ID.test(subject.paneId)) throw new Error(`not a pane id: ${subject.paneId}`);
    parts.push('agent', 'attach', subject.paneId, '--takeover');
  }
  return parts.join(' ');
}

/**
 * Which Herdr session the terminal attaches to: the one the gateway itself talks to.
 *
 * This has to be named explicitly. `childEnvironment` strips `HERDR_SESSION` along with the rest of
 * the nesting markers, and a bare `herdr` with no session in the environment falls back to
 * `default` — a different session, with none of the agents Crook is managing in it, which then gets
 * a server started for it as a side effect of merely looking. Taking the name from the same
 * resolver the socket comes from keeps the two halves of Crook pointed at the same Herdr.
 */
export function sessionName(env: NodeJS.ProcessEnv = process.env): string | null {
  const name = resolveHerdrSession(env);
  // Nothing to name: the gateway is on the session-less socket, which is the one a bare client
  // reaches too, so the two halves agree by saying nothing rather than by agreeing on a name.
  if (name === null) return null;
  // The name is interpolated into a shell command below, and it ultimately comes from an
  // environment variable. Anything that isn't plainly a name is treated as no name at all.
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
}

/**
 * Recent output kept for reattach, in characters.
 *
 * A phone drops this socket every time it is pocketed, and coming back to an empty black box would
 * make the terminal useless for the one thing it is for. Full-screen programs repaint anyway — see
 * the resize nudge in `attach` — so this only has to cover the gap, not the history.
 */
const BACKLOG_LIMIT = 128 * 1024;

export interface TerminalGeometry {
  cols: number;
  rows: number;
}

/** What a stated geometry describes. See `target` on the open frame. */
export type TerminalTarget = 'window' | 'pane';

/**
 * How many columns Herdr spends on itself, given a client this wide — or null if it cannot be read.
 *
 * Measured rather than assumed. The sidebar has a configurable width, collapses under a threshold,
 * and is not the only thing that can sit beside a pane, so the only honest source for the number is
 * the layout Herdr just computed. `--current` reports the focused pane, and the layout is shared
 * session state: this runs immediately after our own resize, so the area it reports is the one our
 * client just caused.
 */
const layoutCommand = promisify(execFile);

async function measureChrome(cols: number): Promise<number | null> {
  const name = sessionName();
  const environment = childEnvironment();
  // Put the session back that `childEnvironment` strips. This is a plain API call over the socket
  // rather than a client, so there is no nesting to avoid — it just has to reach the right server.
  if (name) environment.HERDR_SESSION = name;
  try {
    const { stdout } = await layoutCommand(
      process.env.SHELL ?? '/bin/bash',
      ['-lc', `${COMMAND} pane layout --current`],
      { env: environment, cwd: homedir(), timeout: CHROME_TIMEOUT_MS },
    );
    const area: unknown = JSON.parse(stdout)?.result?.layout?.area?.width;
    if (typeof area !== 'number' || !Number.isFinite(area) || area <= 0) return null;
    const chrome = cols - area;
    return chrome >= 0 && chrome < cols ? chrome : null;
  } catch {
    return null;
  }
}

/** Long enough for a socket round trip, short enough that a wedged server does not hold a resize. */
const CHROME_TIMEOUT_MS = 2_000;
/** Matches `COLS` on the wire. Compensation widens a request, so it needs the same ceiling. */
const MAX_COLS = 500;

export interface TerminalSink {
  output(data: string): void;
  exit(code: number | null, signal: number | null): void;
}

/**
 * Environment for the child.
 *
 * The `HERDR_*` markers are stripped rather than passed through: the gateway itself usually runs
 * inside a Herdr pane, so a child would inherit them, and Herdr refuses to start inside itself
 * unless `allow_nested` is set. Removing them is what makes this a plain second client instead of a
 * nested one, and it needs no change to the user's config to work.
 */
function childEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith('HERDR_')) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  return env;
}

export interface TerminalSessionOptions {
  /**
   * What this session shows. Defaults to the whole workspace, which is what the standalone
   * terminal has always been.
   *
   * An agent subject makes {@link TerminalSessionOptions.target} moot: there is no chrome beside
   * the pane, so the client's area and the pane's are the same number and nothing needs measuring.
   * A stated `pane` target is honoured as `window` rather than refused — it is asking for the size
   * this already gives it.
   */
  subject?: TerminalSubject;
  /** See {@link TerminalTarget}. Defaults to sizing the window, which needs no measurement. */
  target?: TerminalTarget;
  /** Injectable for tests, which have no Herdr to ask. */
  measureChrome?: (cols: number) => Promise<number | null>;
}

export class TerminalSession {
  readonly id: string;
  private readonly pty: IPty;
  private readonly backlog: string[] = [];
  private backlogLength = 0;
  private sink: TerminalSink | null = null;
  /** What the client asked for. Compared against, so compensation never reads as a new request. */
  private geometry: TerminalGeometry;
  private readonly target: TerminalTarget;
  private readonly measure: (cols: number) => Promise<number | null>;
  /**
   * Columns Herdr is currently spending on chrome, once anything has been learned.
   *
   * Cached so only the first resize pays for a measurement and every later one is right
   * immediately, and re-learned on each resize because it is not a constant — the sidebar collapses
   * below a threshold, so the overhead at phone width is not the overhead at desktop width.
   */
  private chrome = 0;
  private measuring = false;
  private exited: { code: number | null; signal: number | null } | null = null;
  /**
   * Set the moment a kill is asked for, rather than when the pty gets round to reporting it.
   *
   * `onExit` arrives a tick or more after `kill()`, and in that window the session still looked
   * alive: a close followed immediately by a reopen — which is exactly what remounting the terminal
   * does — adopted the pty on its way out, and the new client was handed `terminal.exit` instead of
   * a terminal.
   */
  private killed = false;

  constructor(
    id: string,
    geometry: TerminalGeometry,
    onExit: () => void,
    options: TerminalSessionOptions = {},
  ) {
    this.id = id;
    this.geometry = geometry;
    const subject = options.subject ?? { kind: 'workspace' };
    this.target = subject.kind === 'agent' ? 'window' : (options.target ?? 'window');
    this.measure = options.measureChrome ?? measureChrome;
    const shell = process.env.SHELL ?? '/bin/bash';
    // A login shell so the child sees the PATH the user's own terminal would, which is what makes
    // a version-managed `herdr` resolvable at all.
    const command = clientCommand(sessionName(), subject);
    this.pty = spawn(shell, ['-lc', command], {
      name: 'xterm-256color',
      cols: geometry.cols,
      rows: geometry.rows,
      cwd: homedir(),
      env: childEnvironment(),
    });
    this.pty.onData(data => {
      this.remember(data);
      this.sink?.output(data);
    });
    this.pty.onExit(({ exitCode, signal }) => {
      this.exited = { code: exitCode, signal: signal ?? null };
      this.sink?.exit(exitCode, signal ?? null);
      onExit();
    });
  }

  get alive(): boolean {
    return this.exited === null && !this.killed;
  }

  /**
   * Points the session at a new socket and hands back what was on screen.
   *
   * Whatever was attached before is dropped rather than kept alongside: two terminals on one pty
   * disagree about size, and the loser of that argument is whichever one the reader is holding.
   */
  attach(sink: TerminalSink, geometry: TerminalGeometry): string {
    this.sink = sink;
    this.resize(geometry, true);
    return this.backlog.join('');
  }

  detach(sink: TerminalSink): void {
    if (this.sink === sink) this.sink = null;
  }

  write(data: string): void {
    if (this.alive) this.pty.write(data);
  }

  /** @param force Repaint even when the size has not changed. See the nudge in {@link apply}. */
  resize(geometry: TerminalGeometry, force = false): void {
    if (!this.alive) return;
    const unchanged = geometry.cols === this.geometry.cols && geometry.rows === this.geometry.rows;
    if (unchanged && !force) return;
    this.geometry = geometry;
    this.apply(this.chrome, unchanged);
    if (this.target === 'pane') void this.relearnChrome();
  }

  /**
   * Puts a geometry on the pty, widened by whatever Herdr is spending on chrome.
   *
   * @param nudge Step a row off and back. A full-screen program only redraws when something tells
   * it the screen moved, so a reattach at an unchanged size would otherwise show the backlog and
   * then nothing at all until the next keystroke. This is the cheapest thing that provokes a
   * redraw without disturbing the layout.
   */
  private apply(chrome: number, nudge: boolean): void {
    if (!this.alive) return;
    const cols = Math.min(this.geometry.cols + chrome, MAX_COLS);
    const rows = this.geometry.rows;
    if (nudge) this.pty.resize(cols, Math.max(2, rows - 1));
    this.pty.resize(cols, rows);
  }

  /**
   * Asks Herdr what the last resize actually gave the pane, and makes up the difference.
   *
   * One correction, not a loop: the answer is a measurement of the layout this session just
   * produced, so a second pass would be measuring its own correction and could ring. If the sidebar
   * collapses as a result of the wider request the next resize re-measures and settles it, and the
   * only cost of being wrong is the gutter that was already there.
   */
  private async relearnChrome(): Promise<void> {
    if (this.measuring) return;
    this.measuring = true;
    try {
      const requested = this.geometry;
      const chrome = await this.measure(Math.min(requested.cols + this.chrome, MAX_COLS));
      // A resize landed while this was in flight, so its own correction is already on the way.
      if (chrome === null || this.geometry !== requested || !this.alive) return;
      if (chrome === this.chrome) return;
      this.chrome = chrome;
      this.apply(chrome, false);
    } finally {
      this.measuring = false;
    }
  }

  kill(): void {
    if (!this.alive) return;
    this.killed = true;
    this.pty.kill();
  }

  private remember(data: string): void {
    this.backlog.push(data);
    this.backlogLength += data.length;
    while (this.backlogLength > BACKLOG_LIMIT && this.backlog.length > 1) {
      this.backlogLength -= this.backlog.shift()?.length ?? 0;
    }
  }
}

/**
 * The live sessions, by id.
 *
 * A session outliving its socket is the whole point — the phone reconnects constantly — so this
 * holds them rather than the connection doing it. Only the pty exiting removes one.
 */
export class TerminalRegistry {
  private readonly sessions = new Map<string, TerminalSession>();

  open(
    id: string,
    geometry: TerminalGeometry,
    options: TerminalSessionOptions = {},
  ): { session: TerminalSession; resumed: boolean } {
    const existing = this.sessions.get(id);
    if (existing?.alive) return { session: existing, resumed: true };
    const session = new TerminalSession(
      id,
      geometry,
      () => {
        if (this.sessions.get(id) === session) this.sessions.delete(id);
      },
      options,
    );
    this.sessions.set(id, session);
    return { session, resumed: false };
  }

  close(id: string): void {
    this.sessions.get(id)?.kill();
  }

  closeAll(): void {
    for (const session of this.sessions.values()) session.kill();
    this.sessions.clear();
  }
}
