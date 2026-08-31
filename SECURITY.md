# Security policy

## Supported versions

Crook has no stable release line yet. Security fixes are applied only to the latest `main`.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository from the **Security** tab. Do not
open a public issue with exploit details. If private reporting is unavailable, open an issue asking
the maintainer to provide a private contact channel, without including sensitive details.

Include affected versions, impact, reproduction steps, and a proposed fix if you have one. Remove
all bearer tokens, pairing URLs, provider credentials, transcripts, command output, local paths,
hostnames, and IP addresses from the report.

## Credential exposure

Anyone with `GATEWAY_SECRET` can run commands as the gateway user. If it is exposed, replace it,
restart the gateway, and pair every client again. If VAPID private keys are exposed, replace both
VAPID keys and re-enable notifications on each client. Provider credentials must never be sent to
the PWA or included in a report.
