import { describe, expect, it } from 'vitest';
import { checkHerdrResumeSetting, readResumeAgentsOnRestore } from './herdr-config.ts';

describe('herdr resume-on-restore requirement', () => {
  it('reads the setting out of the session table only', () => {
    const contents = [
      '[keys]',
      'resume_agents_on_restore = true',
      '',
      '[session]',
      'resume_agents_on_restore = false',
    ].join('\n');
    expect(readResumeAgentsOnRestore(contents)).toBe(false);
  });

  it('ignores comments and tolerates whitespace', () => {
    const contents = ['# [session]', '[session]', '  resume_agents_on_restore=true # on ', ''].join(
      '\n',
    );
    expect(readResumeAgentsOnRestore(contents)).toBe(true);
  });

  it('reports an absent key as unknown rather than false', () => {
    expect(readResumeAgentsOnRestore('[session]\nfoo = 1\n')).toBeNull();
    expect(readResumeAgentsOnRestore('')).toBeNull();
  });

  it('passes only on a confident false', () => {
    const ok = checkHerdrResumeSetting(() => '[session]\nresume_agents_on_restore = false\n');
    expect(ok).toEqual({ ok: true, message: null });
  });

  it('names the file and the consequence when the setting is on', () => {
    const result = checkHerdrResumeSetting(() => '[session]\nresume_agents_on_restore = true\n');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('config.toml');
    expect(result.message).toContain('relaunch');
  });

  it('warns when the config cannot be read at all', () => {
    const result = checkHerdrResumeSetting(() => {
      throw new Error('ENOENT');
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('could not read');
  });
});
