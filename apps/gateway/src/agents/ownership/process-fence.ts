import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { AgentInfo, PaneInfo, PaneProcessInfo, PaneProcessInfoProcess } from '@crook/shared';
import { agentInfoSchema, paneInfoSchema, paneProcessInfoResultSchema } from '@crook/shared';
import { isUnresumableSessionId } from '../../herdr.ts';
import type { HerdrRequestClient, HerdrTransferMethod } from './herdr-clients.ts';
import type { LeaseState } from './state-machine.ts';

export type ProviderKind = 'claude' | 'opencode';

export type TransferState = LeaseState;

export interface TransferAuthorization {
  conversationId: string;
  expectedState: TransferState;
  ownershipEpoch: number;
  leaseNonce: string;
  paneId: string;
  terminalId: string;
}

export interface LeaseAuthorizer {
  isAuthorized(authorization: TransferAuthorization): Promise<boolean>;
}

export interface ProcfsReader {
  processStartTime(pid: number): Promise<string | null>;
}

export interface HandoffDiagnostic {
  code:
    | 'lease_stale'
    | 'observation_failed'
    | 'pane_moved'
    | 'terminal_replaced'
    | 'agent_mismatch'
    | 'busy'
    | 'conflict'
    | 'pending_interaction'
    | 'provider_mismatch'
    | 'session_missing'
    | 'session_mismatch'
    | 'cwd_missing'
    | 'cwd_mismatch'
    | 'process_missing'
    | 'process_ambiguous'
    | 'process_changed'
    | 'pid_reused'
    | 'process_identity_unavailable'
    | 'mutation_failed'
    | 'shell_ambiguous'
    | 'orphaned_pane'
    | 'split_brain_detected';
  message: string;
  details?: Record<string, unknown> | undefined;
}

export type SafetyResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      disposition: 'rejected' | 'recovery_required';
      diagnostic: HandoffDiagnostic;
    };

export interface NativeProcessFence {
  authorization: TransferAuthorization;
  provider: ProviderKind;
  nativeSessionId: string;
  canonicalCwd: string;
  pid: number;
  processStartTime: string;
  processGroupId: number;
  shellPid: number;
  argv: string[];
  tty: string | null;
  /** Whether the native CLI was started with permission checks bypassed. */
  bypassPermissions: boolean;
}

export interface ShellFence {
  paneId: string;
  terminalId: string;
  shellPid: number;
  shellStartTime: string;
  tty: string | null;
}

export interface CaptureFenceInput {
  client: HerdrRequestClient<HerdrTransferMethod>;
  authorizer: LeaseAuthorizer;
  authorization: TransferAuthorization;
  provider: ProviderKind;
  nativeSessionId: string;
  cwd: string;
  procfs?: ProcfsReader | undefined;
}

interface ObservedNativeProcess {
  pane: PaneInfo;
  agent: AgentInfo;
  processInfo: PaneProcessInfo;
  process: PaneProcessInfoProcess;
  canonicalCwd: string;
  argv: string[];
}

export const localProcfs: ProcfsReader = {
  async processStartTime(pid) {
    try {
      return parseProcStatStartTime(await readFile(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  },
};

export function parseProcStatStartTime(stat: string): string | null {
  const commandEnd = stat.lastIndexOf(') ');
  if (commandEnd < 0) return null;
  const fieldsAfterCommand = stat
    .slice(commandEnd + 2)
    .trim()
    .split(/\s+/);
  const startTime = fieldsAfterCommand[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

export async function captureNativeProcessFence(
  input: CaptureFenceInput,
): Promise<SafetyResult<NativeProcessFence>> {
  if (!(await input.authorizer.isAuthorized(input.authorization))) {
    return failure('recovery_required', 'lease_stale', 'The transfer lease is no longer current');
  }
  const observed = await observeNativeProcess(input);
  if (!observed.ok) return observed;
  const processStartTime = await (input.procfs ?? localProcfs).processStartTime(
    observed.value.process.pid,
  );
  if (!processStartTime) {
    return failure(
      'rejected',
      'process_identity_unavailable',
      'The native process start identity is unavailable; automatic transfer is disabled',
      { pid: observed.value.process.pid },
    );
  }
  const processGroupId = observed.value.processInfo.foreground_process_group_id;
  const shellPid = observed.value.processInfo.shell_pid;
  if (!processGroupId || !shellPid) {
    return failure(
      'recovery_required',
      'process_identity_unavailable',
      'Herdr did not report an unambiguous process group and shell PID',
    );
  }
  if (!(await input.authorizer.isAuthorized(input.authorization))) {
    return failure(
      'recovery_required',
      'lease_stale',
      'The transfer lease changed during inspection',
    );
  }
  return {
    ok: true,
    value: {
      authorization: input.authorization,
      provider: input.provider,
      nativeSessionId: input.nativeSessionId,
      canonicalCwd: observed.value.canonicalCwd,
      pid: observed.value.process.pid,
      processStartTime,
      processGroupId,
      shellPid,
      argv: observed.value.argv,
      tty: observed.value.processInfo.tty ?? null,
      bypassPermissions: bypassesPermissions(input.provider, observed.value.argv),
    },
  };
}

/**
 * Reads a native CLI's own permission posture off the command line it was started with.
 *
 * The argv is already fenced — it is compared on every revalidation — so it is the one description
 * of the session that Crook can trust across the handoff. A person who started the agent with
 * permissions bypassed does not want the phone re-asking what the terminal never asked, and the
 * terminal must get the same agent back when control returns.
 *
 * Only Claude has this notion; OpenCode's argv is left alone.
 */
export function bypassesPermissions(provider: ProviderKind, argv: string[]): boolean {
  if (provider !== 'claude') return false;
  return argv.some((argument, index) => {
    if (argument === '--dangerously-skip-permissions') return true;
    if (argument === '--permission-mode') return argv[index + 1] === 'bypassPermissions';
    return argument === '--permission-mode=bypassPermissions';
  });
}

export async function revalidateNativeProcessFence(input: {
  client: HerdrRequestClient<HerdrTransferMethod>;
  authorizer: LeaseAuthorizer;
  fence: NativeProcessFence;
  procfs?: ProcfsReader | undefined;
}): Promise<SafetyResult<NativeProcessFence>> {
  const captured = await captureNativeProcessFence({
    client: input.client,
    authorizer: input.authorizer,
    authorization: input.fence.authorization,
    provider: input.fence.provider,
    nativeSessionId: input.fence.nativeSessionId,
    cwd: input.fence.canonicalCwd,
    procfs: input.procfs,
  });
  if (!captured.ok) return captured;
  const current = captured.value;
  if (current.pid !== input.fence.pid) {
    return failure('recovery_required', 'process_changed', 'The foreground provider PID changed', {
      expected: input.fence.pid,
      observed: current.pid,
    });
  }
  if (current.processStartTime !== input.fence.processStartTime) {
    return failure('recovery_required', 'pid_reused', 'The provider PID was reused', {
      pid: current.pid,
    });
  }
  if (
    current.processGroupId !== input.fence.processGroupId ||
    current.shellPid !== input.fence.shellPid ||
    current.tty !== input.fence.tty ||
    !sameStrings(current.argv, input.fence.argv)
  ) {
    return failure(
      'recovery_required',
      'process_changed',
      'The foreground provider process identity changed',
    );
  }
  return captured;
}

export async function inspectNativeExit(input: {
  client: HerdrRequestClient<HerdrTransferMethod>;
  authorizer: LeaseAuthorizer;
  fence: NativeProcessFence;
  procfs?: ProcfsReader | undefined;
}): Promise<SafetyResult<{ exited: boolean; shell: ShellFence | null }>> {
  if (!(await input.authorizer.isAuthorized(input.fence.authorization))) {
    return failure('recovery_required', 'lease_stale', 'The transfer lease is no longer current');
  }
  const topology = await observePaneProcesses(input.client, input.fence.authorization);
  if (!topology.ok) return topology;
  const { processInfo } = topology.value;
  const providerProcesses = (processInfo.foreground_processes ?? []).filter(process =>
    isProviderProcess(process, input.fence.provider),
  );
  const expected = providerProcesses.find(process => process.pid === input.fence.pid);
  if (expected) {
    const startTime = await (input.procfs ?? localProcfs).processStartTime(expected.pid);
    if (!startTime) {
      // Herdr still lists the process but procfs no longer can: its process table is refreshed on
      // its own schedule, so it lags the exit this poll is waiting for. Reading that lag as an
      // identity failure meant a stop sequence that had *worked* was reported as a failed transfer,
      // and the user was left with the agent killed, the pane at a bare shell, and the conversation
      // in recovery.
      //
      // Report the exit and let the loop keep polling. Nothing is committed on this answer: with no
      // shell fence the caller only converges once Herdr positively puts the expected shell back in
      // the foreground, and gives up as `shell_ambiguous` if it never does. So the worst case for a
      // process that is somehow alive but unreadable is the same bounded recovery as before, minus
      // the false alarm for the case that actually happens.
      return { ok: true, value: { exited: true, shell: null } };
    }
    if (startTime !== input.fence.processStartTime) {
      return failure('recovery_required', 'pid_reused', 'The provider PID was reused', {
        pid: expected.pid,
      });
    }
    if (providerProcesses.length !== 1) {
      return failure(
        'recovery_required',
        'split_brain_detected',
        'More than one native provider process is present',
        { pids: providerProcesses.map(process => process.pid) },
      );
    }
    return { ok: true, value: { exited: false, shell: null } };
  }
  if (providerProcesses.length > 0) {
    return failure(
      'recovery_required',
      'split_brain_detected',
      'A different native provider process appeared during handoff',
      { pids: providerProcesses.map(process => process.pid) },
    );
  }
  const shellPid = processInfo.shell_pid;
  const shellAtForeground =
    shellPid !== null &&
    shellPid !== undefined &&
    processInfo.foreground_process_group_id === shellPid &&
    (processInfo.foreground_processes ?? []).some(process => process.pid === shellPid);
  if (!shellAtForeground || shellPid !== input.fence.shellPid) {
    return { ok: true, value: { exited: true, shell: null } };
  }
  const shellStartTime = await (input.procfs ?? localProcfs).processStartTime(shellPid);
  if (!shellStartTime) {
    return failure(
      'recovery_required',
      'process_identity_unavailable',
      'The shell process start identity is unavailable',
      { pid: shellPid },
    );
  }
  return {
    ok: true,
    value: {
      exited: true,
      shell: {
        paneId: input.fence.authorization.paneId,
        terminalId: input.fence.authorization.terminalId,
        shellPid,
        shellStartTime,
        tty: processInfo.tty ?? null,
      },
    },
  };
}

export async function detectUnexpectedNativeProcess(input: {
  client: HerdrRequestClient<HerdrTransferMethod>;
  authorizer: LeaseAuthorizer;
  authorization: TransferAuthorization;
  provider: ProviderKind;
}): Promise<SafetyResult<{ clear: true }>> {
  if (!(await input.authorizer.isAuthorized(input.authorization))) {
    return failure('recovery_required', 'lease_stale', 'The ownership lease is no longer current');
  }
  const topology = await observePaneProcesses(input.client, input.authorization);
  if (!topology.ok) return topology;
  const native = (topology.value.processInfo.foreground_processes ?? []).filter(process =>
    isProviderProcess(process, input.provider),
  );
  if (native.length > 0) {
    return failure(
      'recovery_required',
      'split_brain_detected',
      'A native provider process appeared while Crook owns the conversation',
      { pids: native.map(process => process.pid) },
    );
  }
  return { ok: true, value: { clear: true } };
}

async function observeNativeProcess(
  input: CaptureFenceInput,
): Promise<SafetyResult<ObservedNativeProcess>> {
  const topology = await observePaneAndProcesses(input.client, input.authorization);
  if (!topology.ok) return topology;
  const { pane, agent, processInfo } = topology.value;
  // What the agent is doing is not a fence concern. The fence exists to prove this pane is still
  // the provider, session and process the binding names; a working agent fails none of that, and
  // the stop sequence is what ends the turn. This gate also had to be lifted for the stop itself:
  // revalidation runs between Ctrl+C attempts, when the agent is at its busiest.
  if (
    !matchesProvider(pane.agent, input.provider) ||
    !matchesProvider(agent.agent, input.provider)
  ) {
    return failure('recovery_required', 'provider_mismatch', 'The observed provider changed');
  }
  const paneSession = nativeSessionId(pane, input.provider);
  const agentSession = nativeSessionId(agent, input.provider);
  if (!sessionMatchesBinding(input.nativeSessionId, paneSession, agentSession)) {
    if (!isUnresumableSessionId(input.nativeSessionId) && (!paneSession || !agentSession)) {
      return failure('rejected', 'session_missing', 'The native provider session is not resumable');
    }
    return failure('recovery_required', 'session_mismatch', 'The native provider session changed', {
      expected: input.nativeSessionId,
      pane: paneSession,
      agent: agentSession,
    });
  }
  const expectedCwd = canonicalPath(input.cwd);
  const paneCwd = pane.foreground_cwd ?? pane.cwd;
  const agentCwd = agent.foreground_cwd ?? agent.cwd;
  if (!paneCwd || !agentCwd) {
    return failure('rejected', 'cwd_missing', 'Herdr did not report a canonicalizable cwd');
  }
  if (canonicalPath(paneCwd) !== expectedCwd || canonicalPath(agentCwd) !== expectedCwd) {
    return failure('recovery_required', 'cwd_mismatch', 'The Herdr cwd changed', {
      expected: expectedCwd,
      pane: canonicalPath(paneCwd),
      agent: canonicalPath(agentCwd),
    });
  }
  const candidates = (processInfo.foreground_processes ?? []).filter(process =>
    isProviderProcess(process, input.provider),
  );
  if (candidates.length === 0) {
    return failure('recovery_required', 'process_missing', 'No native provider process is present');
  }
  if (candidates.length !== 1) {
    return failure(
      'recovery_required',
      'process_ambiguous',
      'The native provider process identity is ambiguous',
      { pids: candidates.map(process => process.pid) },
    );
  }
  const process = candidates[0];
  if (!process) {
    return failure('recovery_required', 'process_missing', 'No native provider process is present');
  }
  if (!process.cwd) {
    return failure('rejected', 'cwd_missing', 'The native process cwd is unavailable');
  }
  const processCwd = canonicalPath(process.cwd);
  if (processCwd !== expectedCwd) {
    return failure('recovery_required', 'cwd_mismatch', 'The native process cwd changed', {
      expected: expectedCwd,
      observed: processCwd,
    });
  }
  const argv = processArgv(process);
  if (argv.length === 0) {
    return failure(
      'rejected',
      'process_identity_unavailable',
      'The native process argv is unavailable',
    );
  }
  return {
    ok: true,
    value: { pane, agent, processInfo, process, canonicalCwd: expectedCwd, argv },
  };
}

/**
 * Observes the pane and its processes without requiring Herdr to know of an agent there.
 *
 * The checks that only read process state run at moments when the pane deliberately has no
 * registered agent — while Crook owns it, or while the native provider is on its way out. Herdr
 * drops the agent entry then, and demanding one turned the absence of a native provider, the very
 * thing those checks want to confirm, into an observation failure that pushed a healthy
 * conversation into recovery.
 */
async function observePaneProcesses(
  client: HerdrRequestClient<HerdrTransferMethod>,
  authorization: TransferAuthorization,
): Promise<SafetyResult<{ pane: PaneInfo; processInfo: PaneProcessInfo }>> {
  try {
    const [paneResult, processResult] = await Promise.all([
      client.request('pane.get', { pane_id: authorization.paneId }),
      client.request('pane.process_info', { pane_id: authorization.paneId }),
    ]);
    const pane = paneInfoSchema.parse(paneResult.pane);
    const processInfo = paneProcessInfoResultSchema.parse(processResult).process_info;
    if (pane.pane_id !== authorization.paneId || processInfo.pane_id !== authorization.paneId) {
      return failure('recovery_required', 'pane_moved', 'The Herdr pane identity changed');
    }
    if (pane.terminal_id !== authorization.terminalId) {
      return failure('recovery_required', 'terminal_replaced', 'The Herdr terminal was replaced');
    }
    return { ok: true, value: { pane, processInfo } };
  } catch (error) {
    return failure('recovery_required', 'observation_failed', 'Herdr process inspection failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function observePaneAndProcesses(
  client: HerdrRequestClient<HerdrTransferMethod>,
  authorization: TransferAuthorization,
): Promise<SafetyResult<{ pane: PaneInfo; agent: AgentInfo; processInfo: PaneProcessInfo }>> {
  try {
    const [paneResult, agentResult, processResult] = await Promise.all([
      client.request('pane.get', { pane_id: authorization.paneId }),
      client.request('agent.get', { target: authorization.paneId }),
      client.request('pane.process_info', { pane_id: authorization.paneId }),
    ]);
    const pane = paneInfoSchema.parse(paneResult.pane);
    const agent = agentInfoSchema.parse(agentResult.agent);
    const processInfo = paneProcessInfoResultSchema.parse(processResult).process_info;
    if (
      pane.pane_id !== authorization.paneId ||
      agent.pane_id !== authorization.paneId ||
      processInfo.pane_id !== authorization.paneId
    ) {
      return failure('recovery_required', 'pane_moved', 'The Herdr pane identity changed');
    }
    if (
      pane.terminal_id !== authorization.terminalId ||
      agent.terminal_id !== authorization.terminalId
    ) {
      return failure('recovery_required', 'terminal_replaced', 'The Herdr terminal was replaced');
    }
    if (pane.tab_id !== agent.tab_id || pane.workspace_id !== agent.workspace_id) {
      return failure('recovery_required', 'agent_mismatch', 'The pane and agent topology disagree');
    }
    return { ok: true, value: { pane, agent, processInfo } };
  } catch (error) {
    return failure('recovery_required', 'observation_failed', 'Herdr process inspection failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether the sessions Herdr reports for a pane are the ones a binding may be fenced against.
 *
 * Usually that means both sides naming the bound session. But Herdr resolves no session for an
 * OpenCode pane ever, so insisting on an id here rejected every take-control of an OpenCode agent
 * as `session_missing`, and the phone, applying the same predicate, did not even offer the button.
 *
 * Herdr reporting nothing is therefore not evidence of a different session — it is Herdr having
 * nothing to say, which for OpenCode is the permanent condition. It matches whatever the binding
 * holds. That covers a pane-keyed binding, where the placeholder recorded exactly this, and it
 * covers the case that reintroduced the bug: a returned OpenCode agent now keeps its *real*
 * session id, because Crook resumes it by writing that id on the command line itself, and a real
 * id could never equal the null Herdr will always report for it.
 *
 * A session Herdr *does* name, that disagrees, is genuinely new and still goes to the mismatch
 * path. The pane is not thereby taken on trust: the fence still checks provider, cwd, argv, PID,
 * process group, and shell PID, none of which a session id was carrying.
 */
export function sessionMatchesBinding(
  bound: string,
  paneSession: string | null,
  agentSession: string | null,
): boolean {
  if (paneSession === null && agentSession === null) return true;
  if (isUnresumableSessionId(bound)) return false;
  return paneSession === bound && agentSession === bound;
}

function nativeSessionId(value: PaneInfo | AgentInfo, provider: ProviderKind): string | null {
  const session = value.agent_session;
  if (session?.kind !== 'id') return null;
  const id = session.value.trim();
  if (!id) return null;
  const agentMatches = session.agent.toLowerCase() === provider;
  const sourceMatches = provider === 'claude' && session.source.toLowerCase().includes('claude');
  return agentMatches || sourceMatches ? id : null;
}

function matchesProvider(value: string | null, provider: ProviderKind): boolean {
  return value?.toLowerCase() === provider;
}

function processArgv(process: PaneProcessInfoProcess): string[] {
  if (process.argv && process.argv.length > 0) return process.argv;
  if (process.argv0) return [process.argv0];
  return [];
}

/**
 * Reports whether a pane's foreground process is the provider's own CLI.
 *
 * Only the executable names are considered — never the rest of the argv. Crook's standby CLI is
 * spawned as `node .../standby/dist/cli.js --provider claude`, so any predicate that searches the
 * whole command line finds that argument and mistakes standby for the native provider it replaced.
 */
export function isProviderProcess(
  process: PaneProcessInfoProcess,
  provider: ProviderKind,
): boolean {
  const names = [process.name, process.argv0, ...(process.argv?.slice(0, 2) ?? [])]
    .filter((value): value is string => Boolean(value))
    .map(value => basename(value).toLowerCase());
  return names.some(name =>
    provider === 'claude'
      ? name === 'claude' || name === 'claude-code'
      : name === 'opencode' || name === 'opencode-ai',
  );
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function failure(
  disposition: 'rejected' | 'recovery_required',
  code: HandoffDiagnostic['code'],
  message: string,
  details?: Record<string, unknown>,
): SafetyResult<never> {
  return {
    ok: false,
    disposition,
    diagnostic: { code, message, ...(details ? { details } : {}) },
  };
}
