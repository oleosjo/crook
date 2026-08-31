import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';

const DEFAULT_HEALTH_INTERVAL_MS = 400;
const FIRST_HEALTH_INTERVAL_MS = 75;
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const LOG_TAIL_LINES = 40;

interface ChildServerOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv | undefined;
  killGraceMs?: number | undefined;
}

export interface HealthWaitOptions {
  intervalMs?: number | undefined;
  timeoutMs?: number | undefined;
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

export class ChildServerProcess {
  readonly process: ChildProcess;

  private readonly logLines: string[] = [];
  private readonly killGraceMs: number;
  private spawnError: Error | null = null;
  private exited = false;

  constructor(options: ChildServerOptions) {
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.process = spawn(options.command, options.args, {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    });
    for (const stream of [this.process.stdout, this.process.stderr]) {
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => this.appendLogs(chunk));
    }
    this.process.once('error', error => {
      this.spawnError = error;
    });
    this.process.once('exit', () => {
      this.exited = true;
    });
  }

  get pid(): number | null {
    return this.exited ? null : (this.process.pid ?? null);
  }

  get processExited(): boolean {
    return this.exited;
  }

  diagnostic(lines = 8): string {
    return this.logLines.slice(-lines).join(' | ');
  }

  /**
   * Polls until the server answers, backing off from a fast first look to `intervalMs`.
   *
   * A flat 400ms interval charged every launch an average 200ms of pure waiting after the server
   * was already up — the poll that would have seen it healthy was asleep. Servers vary by seconds
   * in how long they take (`opencode serve` is a little over three), so the ramp keeps the tail
   * cheap while making the moment of readiness cost close to nothing.
   */
  async waitUntilHealthy(
    check: () => Promise<boolean>,
    options: HealthWaitOptions = {},
  ): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const intervalMs = options.intervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    let wait = Math.min(FIRST_HEALTH_INTERVAL_MS, intervalMs);
    while (Date.now() < deadline) {
      if (this.spawnError) throw this.spawnError;
      if (this.exited) return false;
      if (await check()) return true;
      await delay(wait);
      wait = Math.min(wait * 2, intervalMs);
    }
    return false;
  }

  async stop(): Promise<void> {
    const pid = this.process.pid;
    if (pid === undefined) return;
    this.signalGroup(pid, 'SIGTERM');
    await this.waitForGroupExit(pid, this.killGraceMs);
    if (this.groupExists(pid)) {
      this.signalGroup(pid, 'SIGKILL');
      await this.waitForGroupExit(pid, this.killGraceMs);
    }
    await this.waitForExit(this.killGraceMs);
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(resolve, timeoutMs);
      this.process.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        this.process.kill(signal);
      } catch {
        // The process exited between the state check and signal delivery.
      }
    }
  }

  private groupExists(pid: number): boolean {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  private async waitForGroupExit(pid: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.groupExists(pid) && Date.now() < deadline) await delay(10);
  }

  private appendLogs(chunk: string): void {
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.logLines.push(trimmed);
      if (this.logLines.length > LOG_TAIL_LINES) this.logLines.shift();
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
