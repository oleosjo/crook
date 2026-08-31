import { homedir } from 'node:os';
import { join } from 'node:path';
import { ManagedGatewayRuntime } from '../agents/runtime.ts';
import { herdr } from '../herdr-client.ts';
import { CrookDatabase, databasePath } from '../storage/database.ts';

export const chatDatabase = new CrookDatabase(databasePath());

const standbySocketPath =
  process.env.CROOK_STANDBY_SOCKET ??
  join(process.env.XDG_RUNTIME_DIR ?? join(homedir(), '.local', 'state', 'crook'), 'standby.sock');

export const managedGatewayRuntime = new ManagedGatewayRuntime({
  database: chatDatabase,
  herdr,
  standbySocketPath,
});

export const chatRegistry = managedGatewayRuntime.chatRegistry;

export function startChatRuntime(): Promise<void> {
  return managedGatewayRuntime.start();
}
