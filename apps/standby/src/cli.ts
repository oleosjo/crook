#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StandbyClient, type StandbyConfig } from './client.js';
import type { Provider } from './protocol.js';
import { TerminalRenderer } from './renderer.js';

async function main(): Promise<number> {
  let config: StandbyConfig;
  try {
    config = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    usage();
    return 2;
  }

  const renderer = new TerminalRenderer(process.stdout);
  const client = new StandbyClient(config, { input: process.stdin, renderer });
  let signalled = false;
  const signal = () => {
    if (signalled) return;
    signalled = true;
    client.detach('signal');
  };
  const running = client.run();
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  process.once('SIGHUP', signal);

  const result = await running;
  if ('message' in result) process.stderr.write(`${result.message}\n`);
  if (result.reason === 'stale_epoch' || result.reason === 'standby_replaced') return 3;
  if (result.reason === 'authentication_failed') return 4;
  if (result.reason === 'failed') return 1;
  return 0;
}

export function parseArgs(argv: string[]): StandbyConfig {
  const values = new Map<string, string>();
  const allowed = new Set(['--socket', '--capability', '--standby-id', '--epoch', '--provider']);
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || value === undefined || value.length === 0) {
      throw new Error(`Invalid argument: ${key ?? ''}`);
    }
    if (!allowed.has(key)) throw new Error(`Unknown argument: ${key}`);
    if (values.has(key)) throw new Error(`Duplicate argument: ${key}`);
    values.set(key, value);
  }
  const socketPath = required(values, '--socket');
  if (!socketPath.startsWith('/')) throw new Error('--socket must be an absolute Unix socket path');
  const provider = required(values, '--provider');
  if (provider !== 'claude' && provider !== 'opencode') {
    throw new Error('--provider must be claude or opencode');
  }
  return {
    socketPath,
    capability: required(values, '--capability'),
    standbyId: required(values, '--standby-id'),
    epoch: required(values, '--epoch'),
    provider: provider as Provider,
  };
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function usage(): void {
  process.stderr.write(
    'Usage: crook-standby --socket PATH --capability VALUE --standby-id ID --epoch EPOCH --provider claude|opencode\n',
  );
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(realpathSync(entrypoint)).href) {
  process.exitCode = await main();
}
