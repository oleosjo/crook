import { isIP } from 'node:net';
import { hostname } from 'node:os';
import {
  clientFrameSchema,
  type TerminalServerFrame,
  terminalClientFrameSchema,
} from '@crook/shared';
import { listHerdrSessions, resolveHerdrSession, resolveHerdrSocketPath } from '@crook/shared/node';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getGatewaySecret, isAuthorized } from './auth.ts';
import { serializeChatFrame } from './chat/frames.ts';
import {
  chatDatabase,
  chatRegistry,
  managedGatewayRuntime,
  startChatRuntime,
} from './chat/runtime.ts';
import { herdr } from './herdr-client.ts';
import { warnOnHerdrResumeSetting } from './herdr-config.ts';
import { printPairingQr } from './pairing.ts';
import { routes } from './routes.ts';
import { TerminalRegistry, type TerminalSubject } from './terminal/session.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '::';

// This machine's own name, not a name baked into the source: the phone reaches the gateway by
// hostname on the LAN, and which hostname that is differs per machine.
const allowedHosts = new Set(
  (process.env.ALLOWED_HOSTS ?? hostname())
    .split(',')
    .map(name => name.trim())
    .filter(Boolean),
);

function isAllowedHost(raw: string): boolean {
  const hostname = raw
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (hostname === '' || hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (allowedHosts.has(hostname)) return true;
  return isIP(hostname) !== 0;
}

const app = new Hono();

await startChatRuntime();

app.use('*', async (c, next) => {
  const host = c.req.header('host') ?? '';
  if (!isAllowedHost(host)) {
    return c.json({ error: { code: 'forbidden', message: 'host not allowed' } }, 403);
  }
  return next();
});

app.use('*', cors());

const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const wsHandler = upgradeWebSocket(() => {
  const chatSocket = {};
  return {
    onOpen: (_evt, ws) => {
      chatRegistry.attachSocket(chatSocket, frame => ws.send(serializeChatFrame(frame)));
      console.log('[gateway] ws client connected');
    },
    onMessage: (evt, ws) => {
      if (evt.data === 'ping') {
        ws.send('pong');
        return;
      }
      if (typeof evt.data !== 'string') return;
      try {
        const parsed = clientFrameSchema.safeParse(JSON.parse(evt.data));
        if (!parsed.success) return;
        if (parsed.data.type === 'ping') ws.send('pong');
        else chatRegistry.handleClientFrame(chatSocket, parsed.data);
      } catch {
        // Ignore malformed client frames without disturbing other subscriptions.
      }
    },
    onClose: () => {
      chatRegistry.detachSocket(chatSocket);
    },
  };
});

app.get(
  '/ws',
  (c, next) => {
    if (!isAuthorized(c.req.query('token'))) {
      return c.json({ error: { code: 'unauthorized', message: 'invalid token' } }, 401);
    }
    return next();
  },
  wsHandler,
);

/**
 * Crook's own terminal.
 *
 * Off with `CROOK_TERMINAL=0`. On by default because it grants nothing the gateway does not already
 * grant: anything holding the token can launch an agent in any directory, permissions bypassed, so
 * a shell is the same authority stated plainly rather than a new one. It is still the bluntest
 * surface here, and it is worth knowing it is the reason the token must not reach the open internet.
 */
const terminalEnabled = process.env.CROOK_TERMINAL !== '0';
const terminals = new TerminalRegistry();
const TERMINAL_SESSION_ID = 'primary';

/**
 * The pty for a conversation's own pane: which one it is, and what to call it.
 *
 * Keyed by the pane rather than the conversation because the pane is what it is a client of — two
 * readers of one conversation then share a session instead of fighting over the pane's shape, and a
 * conversation whose agent has moved panes gets a new session rather than a stale one pointed at
 * somebody else's terminal.
 *
 * Null means the conversation has no pane to attach to, which is ordinary rather than broken: a
 * Crook-owned agent need never have had one. The caller says so and opens nothing — half a terminal
 * is worse than none, and the alternative here would be silently handing the reader the workspace.
 */
function agentTerminal(conversationId: string): { id: string; subject: TerminalSubject } | null {
  const paneId = managedGatewayRuntime.observedPane(conversationId);
  if (!paneId) return null;
  return { id: `agent:${paneId}`, subject: { kind: 'agent', paneId } };
}

const terminalHandler = upgradeWebSocket(() => {
  let session: ReturnType<TerminalRegistry['open']>['session'] | null = null;
  let sessionId = TERMINAL_SESSION_ID;
  /** See {@link agentTerminal}, and the socket closing below. */
  let attached = false;
  let sink: { output(data: string): void; exit(code: number | null, signal: number | null): void };

  return {
    onOpen: (_evt, ws) => {
      const send = (frame: TerminalServerFrame) => ws.send(JSON.stringify(frame));
      sink = {
        output: data => send({ type: 'terminal.output', data }),
        exit: (code, signal) => send({ type: 'terminal.exit', code, signal }),
      };
      console.log('[gateway] terminal client connected');
    },
    onMessage: (evt, ws) => {
      if (typeof evt.data !== 'string') return;
      const send = (frame: TerminalServerFrame) => ws.send(JSON.stringify(frame));
      let parsed: unknown;
      try {
        parsed = JSON.parse(evt.data);
      } catch {
        return;
      }
      const result = terminalClientFrameSchema.safeParse(parsed);
      if (!result.success) return;
      const frame = result.data;
      if (frame.type === 'ping') {
        ws.send('pong');
        return;
      }
      if (frame.type === 'terminal.open') {
        try {
          const agent = frame.conversation_id ? agentTerminal(frame.conversation_id) : null;
          if (frame.conversation_id && !agent) {
            send({
              type: 'terminal.error',
              message: 'this conversation has no pane to attach a terminal to',
            });
            return;
          }
          sessionId = agent?.id ?? frame.session ?? TERMINAL_SESSION_ID;
          attached = agent !== null;
          const opened = terminals.open(
            sessionId,
            { cols: frame.cols, rows: frame.rows },
            // Only honoured when this call starts the session; a client adopting one someone else
            // opened does not get to redefine what its numbers mean.
            {
              ...(agent ? { subject: agent.subject } : {}),
              ...(frame.target === undefined ? {} : { target: frame.target }),
            },
          );
          session = opened.session;
          const backlog = opened.session.attach(sink, { cols: frame.cols, rows: frame.rows });
          send({
            type: 'terminal.ready',
            session_id: opened.session.id,
            cols: frame.cols,
            rows: frame.rows,
            backlog,
            resumed: opened.resumed,
          });
        } catch (error) {
          send({
            type: 'terminal.error',
            message: error instanceof Error ? error.message : 'could not start a terminal',
          });
        }
        return;
      }
      if (!session) return;
      if (frame.type === 'terminal.close') {
        session.detach(sink);
        terminals.close(sessionId);
        session = null;
        return;
      }
      // A pty that has exited accepts writes and drops them, and the socket carrying them stays
      // perfectly healthy — so a client attached to one goes quiet with nothing to show for it and
      // no reason to reconnect. Say so instead, which is the same thing the session would have said
      // had it died while this client was listening.
      if (!session.alive) {
        send({ type: 'terminal.exit', code: null, signal: null });
        session = null;
        return;
      }
      if (frame.type === 'terminal.input') session.write(frame.data);
      else session.resize({ cols: frame.cols, rows: frame.rows }, frame.force ?? false);
    },
    onClose: () => {
      // The pty deliberately outlives the socket: a phone drops this connection every time it is
      // put away, and killing the session with it would mean losing the attached agent's view.
      session?.detach(sink);
      /*
       * Except when it is attached to a pane, where outliving the socket is the bug.
       *
       * An attached client holds the pane at the phone's shape for everyone sharing it, and Herdr
       * gives the desk its layout back only once that client is gone. A phone put in a pocket
       * therefore left the desktop reading a 44-column pane with nobody looking at it, until
       * something happened to end the session — which is not something the reader at the desk can
       * see or do anything about.
       *
       * Ending it costs nothing, which is what makes this the right trade rather than a lesser
       * evil: the session holds no state of its own. The state is the pane, and the pane is
       * Herdr's — so coming back re-attaches to exactly the same terminal, and Herdr repaints it.
       * The workspace terminal keeps the old behaviour, because there the pty *is* the state.
       */
      if (attached) terminals.close(sessionId);
      session = null;
    },
  };
});

app.get(
  '/terminal',
  (c, next) => {
    if (!terminalEnabled) {
      return c.json({ error: { code: 'disabled', message: 'terminal is disabled' } }, 404);
    }
    if (!isAuthorized(c.req.query('token'))) {
      return c.json({ error: { code: 'unauthorized', message: 'invalid token' } }, 401);
    }
    return next();
  },
  terminalHandler,
);

app.route('/', routes);

app.onError((error, c) => {
  console.error('[gateway] error:', error);
  return c.json({ error: { code: 'internal', message: error.message } }, 500);
});

const server = serve({ fetch: app.fetch, port, hostname: host }, info => {
  console.log(`[gateway] listening on http://${host}:${info.port}`);
  // The session decides which agents exist as far as Crook is concerned, so it is worth saying at
  // boot — an empty board is far easier to explain when the line above it names the herd.
  const session = resolveHerdrSession();
  console.log(
    `[gateway] herdr session: ${session ?? 'none named — using the session-less socket'}`,
  );
  console.log(`[gateway] herdr socket: ${resolveHerdrSocketPath()}`);
  // Said only when it is actionable: several sessions exist and nothing picked one, so the gateway
  // is talking to a Herdr that may well hold none of the agents the reader meant.
  if (session === null && listHerdrSessions().length > 1) {
    console.warn(
      `[gateway] sessions available: ${listHerdrSessions().join(', ')} — set HERDR_SESSION to pick one`,
    );
  }
  console.log(`[gateway] GATEWAY_SECRET: ${getGatewaySecret()}`);
  warnOnHerdrResumeSetting();
  void printPairingQr(getGatewaySecret());
});

injectWebSocket(server);

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[gateway] shutting down');
  await managedGatewayRuntime.close();
  terminals.closeAll();
  herdr.close();
  server.close();
  chatDatabase.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
