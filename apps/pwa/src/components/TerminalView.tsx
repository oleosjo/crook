import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { type MutableRefObject, type ReactNode, useCallback, useEffect, useRef } from 'react';
import type { GatewayConfig } from '../lib/config';
import {
  TerminalConnection,
  type TerminalConnectionOptions,
  type TerminalStatus,
} from '../lib/terminal-connection';
import { advanceDrag, type Drag, isTap, startDrag } from '../lib/terminal-drag';

/**
 * The size the type is drawn at, which is really a decision about columns.
 *
 * Herdr reflows to a single column at or below its `mobile_width_threshold` of 64, and a monospace
 * glyph is about 0.6em wide — so on a 375px phone this lands around 44 columns, comfortably inside
 * the threshold and still large enough to read. Picking the font size and letting the fit addon
 * derive the columns is the right way round: the reader cares about legibility, and Herdr only
 * cares that the number it is told is honest.
 */
const FONT_PX = 13;

/** The app's own palette, so the terminal reads as the same product rather than a pasted-in xterm. */
const THEME = {
  background: '#050708',
  foreground: '#9db0ab',
  cursor: '#7ee0a8',
  cursorAccent: '#050708',
  selectionBackground: '#16303a',
  black: '#07090a',
  red: '#d4715a',
  green: '#7ee0a8',
  yellow: '#e8c26a',
  blue: '#8ca0eb',
  magenta: '#b58ceb',
  cyan: '#6fd8d2',
  white: '#aab8c2',
  brightBlack: '#4f5e5b',
  brightRed: '#e0a695',
  brightGreen: '#9df0c0',
  brightYellow: '#f2d78f',
  brightBlue: '#aab8f2',
  brightMagenta: '#cba9f2',
  brightCyan: '#96e8e3',
  brightWhite: '#eaf3f0',
};

export const TERMINAL_STATUS_TEXT: Record<TerminalStatus, string> = {
  connecting: 'Connecting…',
  connected: 'Live',
  disconnected: 'Reconnecting…',
  exited: 'Session ended',
};

/**
 * An emulator on a gateway pty, and the plumbing that keeps it the right shape.
 *
 * Extracted so the two places that show a live terminal are the same terminal: the standalone sheet
 * attached to the whole workspace, and a Herdr-owned chat attached to that conversation's own pane.
 * They differ only in what they open — see {@link TerminalConnectionOptions} — and in what they
 * draw around it, which is the caller's business and not this component's.
 *
 * @param footer Drawn below the emulator with a writer into the pty, for the on-screen keys a soft
 * keyboard does not have. A render prop rather than a fixed strip because the terminal owning its
 * own controls would make every caller's controls the same ones.
 */
export function TerminalView({
  config,
  options,
  onStatus,
  footer,
  reconnectRef,
  className = '',
}: {
  config: GatewayConfig;
  options: TerminalConnectionOptions;
  onStatus?: (status: TerminalStatus, detail?: string) => void;
  footer?: (write: (data: string) => void) => ReactNode;
  /** Filled with a retry, for the caller drawing the status this reports. */
  reconnectRef?: MutableRefObject<(() => void) | null>;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const connectionRef = useRef<TerminalConnection | null>(null);
  // Read by the effect below without being a dependency of it: a caller that rebuilds its handler
  // every render must not be able to tear down a live pty by doing so.
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const retryRef = useRef(reconnectRef);
  retryRef.current = reconnectRef;
  // What the connection is *for*. Changing any of these is opening a different terminal, so they
  // are the only parts of `options` that rebuild one; the rest is read at connect time.
  const { session, conversationId, target } = options;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontFamily: '"Space Mono", ui-monospace, monospace',
      fontSize: FONT_PX,
      lineHeight: 1.15,
      theme: THEME,
      cursorBlink: true,
      // Herdr repaints its own screen and keeps its own history, so a second scrollback here would
      // only be a second, staler copy that the reader can scroll into by accident.
      scrollback: 0,
      allowProposedApi: true,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();

    const connection = new TerminalConnection(
      config,
      {
        onOutput: (data, reset) => {
          if (reset) term.reset();
          term.write(data);
        },
        onStatus: (next, message) => statusRef.current?.(next, message),
      },
      {
        ...optionsRef.current,
        ...(session === undefined ? {} : { session }),
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(target === undefined ? {} : { target }),
      },
    );
    connectionRef.current = connection;
    const retry = retryRef.current;
    if (retry) retry.current = () => connection.reconnect();
    connection.start({ cols: term.cols, rows: term.rows });
    term.onData(data => connection.write(data));

    /*
     * Re-fit at most once a frame, and tell Herdr once the box has stopped moving.
     *
     * A keyboard does not appear, it animates, and the observer and the visual viewport report
     * every step of it. Fitting per frame is local and cheap, so the emulator keeps filling its
     * box the whole way down; stating each of those sizes on the wire is not — every one is a full
     * reflow and repaint of a pane other clients are attached to, arriving as a stutter of
     * half-drawn screens. The size that matters is the one it lands on.
     */
    let frame = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        fit.fit();
        clearTimeout(settle);
        settle = setTimeout(() => connection.resize(term.cols, term.rows), 120);
      });
    };
    // `visualViewport` rather than `resize`: the software keyboard changes the space available
    // without changing the window, and a terminal that keeps its old row count puts the line being
    // typed behind the keyboard.
    const viewport = window.visualViewport;
    const observer = new ResizeObserver(refit);
    observer.observe(host);
    viewport?.addEventListener('resize', refit);
    /*
     * Going away releases a pane; going away releases nothing else.
     *
     * An attached client holds its pane at this screen's shape for every other client sharing it,
     * the desk included — so a phone left on this screen and put down is a desktop stuck reading a
     * 44-column pane with nobody looking at it. Ending the session on the way out hands the shape
     * straight back, and costs only a repaint on return: the state is the pane, and the pane lives
     * in Herdr rather than in this pty.
     *
     * The workspace terminal keeps its session across a pocketed phone, because there the pty is
     * the state — a shell with a directory and a half-typed command in it.
     */
    const release = optionsRef.current.conversationId !== undefined;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') {
        if (release) connection.close();
        return;
      }
      // `start` is a no-op unless the session was ended above, and `probe` is the wake behaviour
      // every terminal here already had.
      if (release) connection.start({ cols: term.cols, rows: term.rows });
      connection.probe();
    };
    const onOnline = () => connection.reconnect();
    // Focus and not just `visibilitychange`: on a desktop, coming back from the terminal Herdr is
    // already running in never hides this page, so nothing else would say the reader moved — and
    // the session is still reflowed to whichever screen they left.
    const onFocus = () => connection.assertGeometry();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);

    term.focus();

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      viewport?.removeEventListener('resize', refit);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(settle);
      // Unmounting is the reader leaving this terminal — pocketing the phone does not come through
      // here — so end the session and hand the pane's shape back to whatever else is attached.
      connection.close();
      connectionRef.current = null;
      if (retry) retry.current = null;
      termRef.current = null;
      term.dispose();
    };
  }, [config, session, conversationId, target]);

  /*
   * The finger, held between touch-down and the click that may follow it.
   *
   * A ref rather than state: nothing on screen depends on it, and a re-render per touch-move on a
   * terminal that is already repainting from the pty is the last thing this screen needs.
   */
  const dragRef = useRef<Drag | null>(null);

  /** One cell of the grid, which is the unit a wheel report is worth. */
  const cellHeight = () => {
    const term = termRef.current;
    const host = hostRef.current;
    if (!term || !host || term.rows <= 0) return 0;
    return host.clientHeight / term.rows;
  };

  /*
   * A wheel event, made by hand, aimed at xterm's own listener.
   *
   * Deliberately not the escape sequence: which bytes a wheel is worth depends on the mouse
   * protocol the program inside the pane asked for, and xterm already knows that — writing them
   * here would be a second, worse copy of a negotiation this side does not otherwise take part in.
   * When no program has asked for the mouse at all, xterm scrolls its own buffer instead, which is
   * empty by design, and the drag simply does nothing rather than doing something wrong.
   *
   * Three details, each of which cost a silent no-op to find:
   *
   * `.xterm-screen` is where the listener is. The wrapper, `.xterm` itself and `.xterm-viewport`
   * all swallow it.
   *
   * Line mode, not pixels. A pixel delta is banked against a row height xterm measures in *device*
   * pixels, so on a 2x phone a delta of one CSS cell is worth half a row and reports nothing at
   * all — the drag moved the finger and the pane sat still. One line is one row on any display.
   *
   * One event per row. A single event asking for several reported once, so a fast drag arrived as
   * a crawl.
   */
  const wheel = (steps: number, x: number, y: number) => {
    const host = hostRef.current;
    const target = host?.querySelector('.xterm-screen');
    if (!target) return;
    for (let sent = 0; sent < Math.abs(steps); sent++) {
      target.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: Math.sign(steps),
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };

  const write = useCallback((data: string) => {
    connectionRef.current?.write(data);
    // Nothing is focused here on the way out. This used to hand focus back to the emulator after
    // every key below it, on the grounds that a hardware keyboard should keep working — but a
    // focus inside a tap is exactly what a phone raises its keyboard for, so pressing ⏎ to answer
    // a prompt buried the answer under a keyboard. The buttons no longer take focus in the first
    // place (see `TERMINAL_KEYS` in ChatScreen), so there is nothing to hand back.
  }, []);

  return (
    <>
      {/*
        The emulator owns every pixel it is given. No padding: a terminal is a grid measured in
        cells, and space inside the scroller is space the fit addon counts as columns it then
        cannot draw in.

        The handlers are what a finger means. xterm listens for focus on a hidden textarea and a
        phone only raises the keyboard for a focus that happens inside a gesture, so without one of
        these the terminal is readable and unusable — but with focus on touch-*down* it is the
        opposite, a keyboard over every attempt to read. See {@link import('../lib/terminal-drag')}
        for the tap-or-scroll decision; the keyboard is raised from the click, which is the gesture
        Safari is surest about, and only for a touch that stayed still.

        `touch-none` because the drag is ours: left to the browser, a vertical swipe here is a
        scroll of a page that does not scroll, and the pointer moves stop arriving halfway through.
      */}
      {/*
        `overflow-hidden` is load-bearing, and not for the emulator's benefit.

        A row xterm has already drawn keeps its width until the pty repaints it at the new one, so
        anything that narrows this box — rotating the phone, the modal going from desk to phone
        width, a session that has ended and cannot repaint at all — leaves rows sticking out past
        the right edge. They reach the modal's own scroller, and the whole screen then slides
        sideways under a scrollbar. Clipped here, a too-wide row is simply the stale row it is until
        the next paint.
      */}
      {/*
        The two a11y rules below want a role and a key handler on anything that takes a click. The
        thing being clicked here is a terminal, and the focusable, keyboard-driven control inside it
        is xterm's own textarea — which is where the role and every key already live. A role on this
        wrapper would announce a second, fictional control in front of it.
      */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: xterm's textarea is the control */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the click exists to hand keys to that textarea */}
      <div
        ref={hostRef}
        onPointerDown={event => {
          dragRef.current = startDrag(event.clientX, event.clientY, event.timeStamp);
          // Held so the moves keep arriving even when the finger leaves the box mid-drag, which on
          // a terminal that fills the screen is most of them. It throws for a pointer that is
          // already gone by the time this runs, which is not a reason to drop the gesture.
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            /* the drag still works, it just stops at the edge of the box */
          }
        }}
        onPointerMove={event => {
          const drag = dragRef.current;
          // A mouse has a wheel of its own, and a pointer with no button down is just a cursor
          // crossing the terminal on its way somewhere.
          if (!drag || event.buttons === 0 || event.pointerType === 'mouse') return;
          const steps = advanceDrag(
            drag,
            event.clientX,
            event.clientY,
            event.timeStamp,
            cellHeight(),
          );
          if (steps !== 0) wheel(steps, event.clientX, event.clientY);
        }}
        onClick={event => {
          const drag = dragRef.current;
          if (drag && !isTap(drag, event.timeStamp)) return;
          termRef.current?.focus();
        }}
        className={`min-h-0 flex-1 touch-none overflow-hidden ${className}`}
      />
      {footer?.(write)}
    </>
  );
}
