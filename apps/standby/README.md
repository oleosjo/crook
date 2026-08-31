# Crook standby CLI

The standby process occupies the associated Herdr pane while Crook owns the provider session. It
only talks to the local gateway Unix socket. It has no browser bearer token and its protocol has no
provider prompt operation.

```sh
crook-standby \
  --socket /run/user/1000/crook-standby.sock \
  --capability HANDOFF_CAPABILITY \
  --standby-id STANDBY_ID \
  --epoch OWNERSHIP_EPOCH \
  --provider claude
```

The capability is an opaque, per-handoff secret. The gateway must create the socket with
user-restricted permissions and must validate the capability, standby ID, and ownership epoch before
sending `gateway.welcome`. Browser credentials must never be put in the launch argv or protocol.

## Gateway integration contract

The transport is a stream of JSON messages. Each message is prefixed by a four-byte unsigned
big-endian payload length. The protocol version is `1`; frames are limited to 1 MiB. Field names and
runtime validation are defined in `src/protocol.ts`.

1. The CLI sends `standby.hello { protocol, capability, standby_id, epoch }` after each connection.
2. The gateway authenticates all three handoff values and responds with `gateway.welcome`. A stale
   epoch must receive `gateway.reject { code: "stale_epoch" }`; the CLI exits and never reconnects or
   resumes the provider.
3. The CLI sends `standby.lifecycle` and periodic `standby.heartbeat` messages. The gateway uses the
   lifecycle/view fields to call Herdr `pane.report_agent`; it answers heartbeats with
   `gateway.heartbeat` using the received sequence. Map `working` and `blocked` directly, `done` to
   `idle`, and preserve `idle`/`unknown`; use activity as the report message. Status changes arrive as
   `gateway.status`. The gateway owns the server-side pane, source, agent-session, and report sequence
   binding for the authenticated standby identity.
4. Enter sends one `standby.transfer_request`. The gateway hands the session back on its own terms:
   it drains and fences the Crook runtime, launches `<cli> --resume <id>` in a **fresh** pane, and
   closes this one. The CLI never starts a provider itself, so there is nothing for it to do after
   the request but keep rendering until its pane goes away.
5. `q` and termination signals send `standby.release` with `detach` or `signal`. The CLI waits
   briefly for `gateway.released`; disconnects are bounded.

Unknown, malformed, unauthenticated, or identity-mismatched gateway messages are rejected locally.
Socket loss causes bounded-delay reconnect and reauthentication; missed heartbeat acknowledgements
force a reconnect.
