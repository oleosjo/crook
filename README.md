# Crook

Watch and steer your coding agents from your phone.

Crook is a PWA and a local gateway that put the agents running on your desk machine — Claude Code
and OpenCode, in Herdr panes or launched by Crook itself — on a phone. It shows what each agent is doing, answers the permission prompts and questions that stop
them, and lets you take a session over and type into it from somewhere else.

It is a personal tool that runs on your own machine and talks to your own phone over your own
network. It is not a hosted service and has no multi-user model: one shared secret, one herd.

> **Project status:** Experimental and source-only. There are no stable releases or compatibility
> guarantees yet; the latest `main` is the only supported version.

## What it does

- **A board of every agent**, sorted by what needs you. Stopped and asking agents come first,
  resting ones stay on the board rather than being hidden.
- **Permission prompts and questions on the phone.** The two things that halt an agent are the two
  things Crook is built to answer away from the desk.
- **Control transfer.** A session is driven either at the desk (Herdr owns it) or from Crook, never
  both. Handing it to Crook parks a standby screen in the Herdr pane; Enter there hands it back.
- **A transcript with real tool detail** — diffs, commands, file reads — rather than a scrape of a
  terminal, wherever the provider gives Crook enough to build one.
- **A terminal**, at the phone's size, for the things a chat cannot do.
- **Push notifications** when an agent stops and needs you.

## Requirements

- A POSIX environment. Crook uses Unix sockets, PTYs, and a POSIX shell; native Windows is not
  currently supported.
- Node 20.19+ or 22.9+, with Corepack. The repository pins the pnpm version it expects.
- Herdr running locally, with its Unix socket reachable. Crook reads the herd through it and hands
  panes back to it. Crook manages one Herdr session, and which one decides what appears on the
  board at all: it uses the only session on the machine if there is exactly one, and otherwise the
  session-less Herdr. Set `HERDR_SESSION` to name one if you keep several.
- Claude Code and/or OpenCode on `PATH`.
- A phone on the same network as the machine, or a tunnel (Tailscale and the like) that reaches it.

One hard requirement of Herdr's own config: `[session] resume_agents_on_restore` must be off. With
it on, a Herdr restart relaunches the CLIs Crook is driving and splits the session in two. The
gateway checks this at boot and warns rather than refusing to start.

The current integration is tested against Herdr 0.8.0 (protocol 19), Claude Code 2.1.251, and
OpenCode 1.18.21. These are tested versions, not strict pins; newer versions may work but can change
provider or protocol behavior.

## Setup

```sh
corepack enable
pnpm install
cp apps/gateway/.env.example apps/gateway/.env
# fill in GATEWAY_SECRET — anything long and random:
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Then run the two halves in separate terminals. The gateway command builds its required standby CLI
before starting:

```sh
pnpm dev:gateway   # the gateway, on PORT (3177 in the example env)
pnpm dev:pwa       # the app, on 5174
```

The gateway prints a pairing QR at startup, and the pairing URL under it.

**Add Crook to the Home Screen first, then pair inside the installed app.** An installed web app
starts with its own storage and inherits nothing from the browser, so a gateway paired in Safari
does not travel into the app added afterwards — it launches unpaired, and you would pair twice.
Open the PWA's address, install it, launch it from the Home Screen, and pair there: scan the QR, or
paste the pairing URL the gateway printed. Either way the payload rides in the URL *fragment*, so
the token never reaches the server hosting the app.

Scanning works either way. A live viewfinder needs a secure page — cameras are gated behind a
secure context — so over plain `http` the scan button opens the phone's own camera app instead and
decodes the photo you take. Serve the app over HTTPS (a Tailscale hostname, say) and the viewfinder
comes back. Re-pairing later lives in Settings, under *Pair with a gateway*.

If the phone cannot resolve the machine by hostname, set `ALLOWED_HOSTS` to a name or address it
can reach; the first entry is what the QR points at. `PWA_ORIGIN` and `GATEWAY_ORIGIN` override the
derived URLs outright, for tunnels and reverse proxies. Every knob is documented in
`apps/gateway/.env.example`.

Push notifications require HTTPS (except on localhost). Push subscriptions are currently kept in
gateway memory, so re-enable notifications in Settings after restarting the gateway.

## Deployment

Crook does not yet ship a container or service definition. For a production-shaped source
deployment:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @crook/gateway start
```

Serve `apps/pwa/dist` from an HTTPS-capable static server with an SPA fallback to `index.html`.
Expose the gateway through HTTPS as well, either at its own origin or behind the same reverse proxy;
preserve websocket upgrades for `/ws` and `/terminal`, and proxy `/api`. Set `PWA_ORIGIN`,
`GATEWAY_ORIGIN`, and `ALLOWED_HOSTS` to the reachable HTTPS names before generating a pairing URL.
A gateway behind a local reverse proxy should normally bind to `HOST=127.0.0.1`.

Do not put `GATEWAY_SECRET` in a Vite variable or a static build. Pair through the URL fragment so
the secret remains in the installed app's local storage. Because websocket authentication uses a
query parameter, configure proxies not to retain query strings in access logs.

## Security model

The gateway authenticates every remote operation with one shared secret: `GATEWAY_SECRET`, sent as
`Authorization: Bearer <secret>` on HTTP and `?token=` on the websockets. Anyone holding it can
drive every agent on the machine — which is to say, run arbitrary commands as you.

So: put the gateway on a private network or a tunnel, never on a public interface. Set
`GATEWAY_SECRET` in `.env`; without it the gateway generates an ephemeral one per boot and every
phone has to be re-paired after a restart. A `Host` header allowlist (`ALLOWED_HOSTS`, plus
localhost and bare IPs) is a guard against DNS rebinding, not an authorization boundary.

The standby CLI is deliberately weaker than the app: it talks only to a local Unix socket, holds a
per-handoff capability rather than the bearer token, and its protocol has no operation that can
prompt a provider.

## Layout

| Path | What it is |
| --- | --- |
| `apps/pwa` | The phone app. React, Vite, Tailwind, installed as a PWA. |
| `apps/gateway` | Hono server: the REST surface under `/api`, the chat websocket, the terminal websocket, SQLite state, push. |
| `apps/standby` | `crook-standby`, the CLI that holds a Herdr pane while Crook owns the session. Has its own README for the protocol. |
| `packages/shared` | The conversation contract and the Herdr socket client, shared by both ends. |
| `packages/claude-runtime` | The Claude Code SDK runtime the gateway drives for Crook-owned sessions. |
| `_docs` | Two reference documents. `v2-plan.md` is the authoritative architecture; `verified-surfaces.md` records what was verified against live Herdr and providers. |

The gateway owns one normalized conversation contract. The PWA receives conversations, parts,
actions and feature flags, and never learns whether the gateway built them from a provider API, a
JSONL transcript, a hook, or a terminal capture. Adding a provider means adding a source behind
that contract, not a branch in the app.

## Scripts

```sh
pnpm test        # every workspace
pnpm typecheck
pnpm check       # biome
pnpm check:write
pnpm build
pnpm knip        # unused files, exports and dependencies
pnpm audit       # known dependency vulnerabilities
pnpm verify      # all release checks above
```

Lefthook formats staged JavaScript and TypeScript files and runs the typecheck on commit. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the complete contributor workflow and
[SECURITY.md](SECURITY.md) for private vulnerability reporting.

## API

Everything under `/api` needs the bearer token.

| Route | |
| --- | --- |
| `GET /api/health` | |
| `GET /api/chat` · `POST /api/chat` | list conversations, start one |
| `GET /api/chat/profiles` | the launch profiles available |
| `GET /api/chat/:id` · `DELETE /api/chat/:id` | read one, close one |
| `POST /api/chat/:id/prompt` · `/interrupt` · `/rename` · `/history` | drive it |
| `POST /api/chat/:id/permission` · `/question` | answer what stopped it |
| `POST /api/chat/:id/control` · `/pane` | transfer ownership, attach a pane |
| `GET /api/chat/:id/diagnostics` | which source produced this conversation, and how faithful it is |
| `GET`/`POST`/`DELETE /api/push/*` | web-push subscription |
| `WS /ws` · `WS /terminal` | live conversation frames; a pty |

Herdr's own mutation, snapshot and pane-read routes are deliberately not proxied — see
`routes-surface.test.ts`, which fails if any of them reappear.

## License

MIT — see [LICENSE](LICENSE). The vendored Herdr schema remains under Apache-2.0; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
