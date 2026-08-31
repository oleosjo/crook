import { describe, expect, it } from 'vitest';
import { ChildServerProcess, findFreePort } from './child-server';

describe('child server process', () => {
  it('allocates an available loopback port', async () => {
    await expect(findFreePort()).resolves.toBeGreaterThan(0);
  });

  it('captures diagnostics, polls health, and stops the process group', async () => {
    const child = new ChildServerProcess({
      command: process.execPath,
      args: ['-e', "console.error('ready-marker'); setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      killGraceMs: 50,
    });
    try {
      await expect(
        child.waitUntilHealthy(async () => child.diagnostic().includes('ready-marker'), {
          intervalMs: 10,
          timeoutMs: 2_000,
        }),
      ).resolves.toBe(true);
      expect(child.pid).toBeTypeOf('number');
    } finally {
      await child.stop();
    }
    expect(child.processExited).toBe(true);
    expect(child.pid).toBeNull();
  });

  it('escalates against descendants after the process-group leader exits', async () => {
    const script = [
      "const { spawn } = require('node:child_process')",
      `spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })`,
      "console.error('descendant-ready')",
      'setInterval(() => {}, 1000)',
    ].join(';');
    const child = new ChildServerProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      killGraceMs: 100,
    });
    await child.waitUntilHealthy(async () => child.diagnostic().includes('descendant-ready'), {
      intervalMs: 10,
      timeoutMs: 2_000,
    });
    const groupId = child.pid;
    expect(groupId).toBeTypeOf('number');

    await child.stop();

    expect(() => process.kill(-(groupId as number), 0)).toThrow(
      expect.objectContaining({ code: 'ESRCH' }),
    );
  });
});
